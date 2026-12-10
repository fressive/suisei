# USB Keystroke Reconstruction Field Playbook

## USB HID Report Layout

**When to use:** You hold a PCAP containing USB traffic from a keyboard and need to know which byte holds modifiers and which bytes hold keycodes before decoding anything.

**Preconditions:** Capture contains USB transactions (`usbmon` on Linux, USBPcap extcap on Windows). Wireshark's `usbhid` dissector is optional but preferred.

Standard boot-keyboard input report (8 bytes):

| Byte | Meaning |
|---|---|
| 0 | Modifier bitmap (`0x02` Left Shift, `0x20` Right Shift, `0x40` Right Alt, `0x10` Left Ctrl). Bits combine. |
| 1 | Reserved; should be `0x00`. OEM-specific use is not portable. |
| 2–7 | Up to six concurrent keycodes as USB usage IDs (`0x04` = a, `0x1E` = 1). `0x00` = no key. |

Usage ID `0x01` (Keyboard ErrorRollOver) fills all six slots when more than six non-modifier keys are held, or signals an unrecognized combination.

**Actions**
1. Confirm the capture is USB, not a raw storage/serial device, by checking `usb.device_address` exists.
2. Treat the 8-byte layout as valid only for boot-protocol keyboards (see next section).

## Identify the Keyboard Interface

**When to use:** Before dumping reports. Busy captures mix keyboards, mice, hubs, and storage devices.

**Preconditions:** Enumeration traffic present in the PCAP.

**Actions**
1. Find HID interface descriptors:

```
usb.transfer_type == 0x02 && usb.endpoint_address.direction == 1 && usb.bDescriptorType == 4 && usb.bInterfaceClass == 3
```

2. Classify by interface protocol:
   - `subclass == 1` and `protocol == 1` → boot keyboard
   - `protocol == 2` → boot mouse
   - `protocol == 0` → no boot protocol; read the HID report descriptor instead of assuming 8 bytes
3. Determine the active protocol. HID devices initialize in report protocol; the host selects boot mode with SET_PROTOCOL (`bRequest = 0x0b`, `wValue = 0`; `wValue = 1` = report protocol). A boot-capable interface does not prove boot mode.

```
tshark -r usb.pcapng -Y 'usb.setup.bRequest == 0x0b' -T fields \
-e frame.number -e usb.bus_id -e usb.device_address \
-e usb.setup.wIndex -e usb.setup.wValue
```

4. If the SET_REQUEST is absent from the capture, verify the observed report layout empirically instead of inferring the mode.
5. Pin all later filters to `usb.bus_id`, `usb.device_address`, and where possible `usb.bInterfaceNumber` (e.g. tuple `1.9.1`).

## Wireshark Interactive Workflow

**When to use:** You want to eyeball keystrokes and export a clean table for scripting.

**Preconditions:** Wireshark with `usbhid` dissector active; ideally the HID report descriptor was captured.

**Actions**
1. Isolate the device's interrupt IN traffic (adjust device address to the target):

```
usb.transfer_type == 0x01 && usb.endpoint_address.direction == 1 && usb.device_address == 3
```

2. Add columns: right-click the `Leftover Capture Data` field (`usb.capdata`) and add `usbhid.boot_report.keyboard.keycode_1` plus other `usbhid.*` fields to follow keystrokes without opening every frame.
3. Drop idle frames:

```
!(usb.capdata == 00:00:00:00:00:00:00:00)
```

4. Export: File → Export Packet Dissections → As CSV. Include `frame.number`, `usb.src`, `usb.capdata`, and decoded modifiers such as `usbhid.boot_report.keyboard.modifier.left_shift` and `usbhid.boot_report.keyboard.modifier.right_alt`.

## Command-Line Extraction

**When to use:** Headless analysis, or you need raw payloads piped into a decoder.

**Preconditions:** `tshark` on PATH; capture in `pcap` or `pcapng` format.

**Actions**
1. Classic pipeline (8-byte reports), dump capdata, filter length, reformat to colon-separated hex:

```
tshark -r ./usb.pcap -Y 'usb.capdata && usb.data_len == 8' -T fields -e usb.capdata | sed 's/../:&/g2' > keystrokes.txt
python3 usbkeyboard.py ./keystrokes.txt
```

2. Preferred on newer captures: use Wireshark's decoded `usbhid.data`, fall back to `usb.capdata`, and split payloads per device:

```
tshark -r usb.pcapng -Y "usb.capdata || usbhid.data" -T fields -E separator=$'\t' -e usb.src -e usb.capdata -e usbhid.data | \
awk -F '\t' '{ payload = ($3 != "" ? $3 : $2); if (payload != "") print payload > "usbdata-" $1 ".txt" }'
```

3. BLE keyboards tunneled over GATT (HOGP): filter `btatt.value && frame.len == 20` and dump hex payloads before decoding.

## Non-Boot Report Layouts

**When to use:** Decoded output is garbage, or every report line starts with a constant prefix / report ID.

**Preconditions:** Access to the raw payload bytes and, ideally, the HID report descriptor.

**Actions**
1. Prefer `usbhid.data` over `usb.capdata` when Wireshark already parsed the HID layer.
2. If every line starts with a constant prefix or report ID, strip it with an offset-aware decoder; never assume byte 0 is the modifier.
3. If the export omits the reserved byte, use a decoder supporting `--no-reserved` or a custom offset.
4. If the HID report descriptor or BLE HOGP report map is in the capture, recover the real field layout from it before writing a parser.

## Report-Protocol Bitmap Decoding

**When to use:** The keyboard's input report is a bitmap rather than six boot key slots.

**Preconditions:** The HID report descriptor must be present in enumeration traffic. If absent, start a new capture, then plug the keyboard in.

**Actions**
1. Locate descriptor frames where Wireshark decoded a Report Size item:

```
tshark -r usb.pcapng -Y 'usbhid.item.global.report_size' -T fields \
-e frame.number -e usb.bus_id -e usb.device_address
```

2. Open one such frame and read the full descriptor. For each keyboard Input report record:
   - Report ID (if declared)
   - Usage Page (`0x07` = keyboard keys)
   - Usage Minimum / Usage Maximum
   - Report Size, Report Count
   - Whether each Input item is Variable or Array
3. Count all preceding Input fields plus constant padding to find the key field's bit offset. Report fields are not necessarily byte-aligned.
4. Interpret the field:
   - One-bit **Variable** field with consecutive keyboard usages → key-state bitmap. Bit 0 maps to the first declared usage, bit 1 to the next, and so on.
   - **Array** → values resolve through the descriptor's usage range, not one pressed key per bit.
5. If a Report ID is declared, select only reports with that prefix and skip its byte when computing offsets.
6. Diff held-usage sets between consecutive reports of the same interface and Report ID; emit only newly pressed usages.

## Stateful Decoding Rules

**When to use:** Any decoder producing wrong output (duplicates, wrong case, missing keys).

**Preconditions:** None beyond the report stream.

**Actions**
1. Emit only newly pressed keycodes relative to the previous report. Boot keyboards report at the idle rate, so the same report repeats before the release event.
2. Maintain modifier state (Shift, Ctrl, AltGr) from byte 0 or parsed fields (`usbhid.boot_report.keyboard.modifier.left_shift`, `usbhid.boot_report.keyboard.modifier.right_alt`).
3. Track toggle keys such as Caps Lock; uppercase output is not controlled by Shift alone.
4. Remember usage IDs are layout-agnostic: `0x1d` is the physical z/y key position depending on the host layout.
5. Expect the result to reflect physical key positions, not necessarily the final glyphs shown on the victim host, for non-US layouts.

## Quick Python Decoder

**When to use:** You need an immediate rough reconstruction without installing a full parser.

**Preconditions:** Python 3; input is plain hex lines, one report per line.

**Actions**
1. Save the script below as `kb.py`.
2. Feed it with the hex lines dumped earlier:

```
python3 kb.py < keystrokes.txt
```

```python
#!/usr/bin/env python3
import sys

NORMAL = {0x04:'a',0x05:'b',0x06:'c',0x07:'d',0x08:'e',0x09:'f',0x0a:'g',0x1c:'y',0x1d:'z',
          0x28:'\n',0x2d:'-',0x2e:'=',0x2f:'[',0x30:']',0x33:';',0x34:"'",0x36:',',0x37:'.'}
SHIFTED = {0x2d:'_',0x2e:'+',0x2f:'{',0x30:'}',0x33:':',0x34:'"',0x36:' '}

prev = set()
caps = False

for raw in sys.stdin:
    raw = raw.strip().replace(':', '')
    if len(raw) != 16:
        continue
    modifier = int(raw[0:2], 16)
    keycodes = [int(raw[i:i+2], 16) for i in range(4, 16, 2)]
    current = {k for k in keycodes if k}
    newly_pressed = [k for k in keycodes if k and k not in prev]
    shift = bool(modifier & 0x22)
    for keycode in newly_pressed:
        if keycode == 0x39:
            caps = not caps
            continue
        char = SHIFTED.get(keycode) if shift else None
        if char is None:
            char = NORMAL.get(keycode, '?')
        if char.isalpha() and (shift ^ caps):
            char = char.upper()
        sys.stdout.write(char)
    prev = current
```

## Off-the-Shelf Decoders

**When to use:** You want richer tooling than the quick script, or no `tshark` in the sandbox.

**Preconditions:** Python 3 (and `tshark` for the tshark-backed extractor only).

**Actions**
1. `ctf-usb-keyboard-parser` — fast CTF-oriented tshark + sed pipeline; use when the capture is already in classic 8-byte form.
2. `CTF-Usb_Keyboard_Parser` (`main.py`) — parses `pcap` and `pcapng` natively, understands `LinkTypeUsbLinuxMmapped` and `LinkTypeUsbPcap`, no `tshark` or external dependency required. Preferred in isolated sandboxes.
3. `USB-HID-decoders` — keyboard, mouse, and tablet visualizers. Run `extract_hid_data.sh` (tshark backend) or `extract_hid_data.py` (scapy backend), then feed the produced text file into the decoder or replay modules to watch keystrokes unfold.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| No `usbhid.*` fields populated | HID report descriptor not captured | Replug the keyboard while capturing, or fall back to raw `usb.capdata` |
| No USB devices listed in Wireshark | USBPcap extcap missing (Windows) | Reinstall/repair USBPcap; it must survive Wireshark upgrades |
| No raw USB URBs on Linux | `usbmon` not enabled | Load/attach `usbmon` and capture against it |
| Nonsense keystrokes | Mixed devices or interfaces | Re-verify the `usb.bus_id` / `usb.device_address` / `usb.bInterfaceNumber` tuple; decode only that pair |
| Mouse movement mixed into text | Composite HID device | Filter by `usb.bInterfaceNumber` for the keyboard interface |
| Keyboard behind a hub or dock | Hub fan-out | Confirm the interface descriptor, then pin filters to the specific device |
| Duplicate characters | Idle reports decoded as presses | Diff against previous report; emit only newly pressed keycodes |
| Wrong case | Caps Lock state ignored | Track `0x39` toggle |
| Wrong character for one key | Non-US layout | Map usage IDs through the target layout table, not the US one |
| Report starts with a constant byte | Report ID present | Use an offset-aware decoder |

## Checklist

**Actions**
1. Identify the HID keyboard interface (class 3, subclass/protocol per table above).
2. Confirm whether boot protocol is active via SET_REQUEST `0x0b`; otherwise derive the layout from the report descriptor.
3. Pin bus/device/interface tuple.
4. Extract per-device payloads (`usbhid.data` preferred, `usb.capdata` fallback).
5. Decode with state: new presses only, modifiers, toggles, layout-aware usage mapping.
6. Validate output against a partial known plaintext fragment from the capture context.
7. Correlate with other artifacts (shell history, on-screen text) to confirm the reconstruction.
