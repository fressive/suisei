# Android Media Pipelines & Image Parsers — Field Playbook

## Reachability triage for media-parser targets

**When to use:** Before writing a single byte of payload, whenever the target is "an image/audio that the phone parsed on its own." It decides whether the bug is zero-click, which process owns it, and which sandbox you are escaping.

Actions:

1. Do not trust the filename, the advertised MIME type, or the app that delivered the file. The decoder is chosen by the *ingress path*.
2. Replay the real ingress on a lab device: message auto-download, notification preview, gallery rescan, share sheet, wallpaper setter, AI résumé/summary feature.
3. Attribute the decode to a process, a SELinux domain, and a mapped library. The process identity is the privilege boundary you are attacking.
4. Snapshot the crash buffer immediately after the ingress action.
5. Enumerate the process and its library mappings. The privileged Samsung indexer path resolves to `libimagecodec.quram.so`; the Google Messages audio path resolves to `libcodec2_soft_ddpdec.so` inside the mediacodec sandbox.
6. Test the identical bytes under four conditions: original extension, misleading common extension, delivery-app MIME type, and four trigger modes (save-only, thumbnail/listing, notification render, explicit open).
7. Classify the result:
   - Crash only on explicit open → not zero-click, low priority.
   - Background crash in a privileged OEM indexer → high-value; the payload inherits that process's permissions.
   - Crash in the sender app → least valuable.

```bash
adb logcat -c
# Deliver/save the seed through the feature being tested, then:
adb logcat -b crash -d -v threadtime > crash.txt
adb shell 'ps -AZ | grep -E "ipservice|media\.codec|mediacodec"'
PID=$(adb shell pidof com.samsung.ipservice | tr -d '\r')
adb shell su -c "grep -E 'quram|codec|skia|hwui' /proc/$PID/maps" # rooted lab device
```

## Confirming Quram as the parser

**When to use:** The sample is named like a JPEG; you need to know a DNG opcode interpreter actually consumed it.

Actions:

1. Check the magic bytes — a DNG reports as TIFF, not JPEG.
2. Confirm opcode lists are present and enumerate their opcode IDs.
3. Confirm the file survived delivery (WhatsApp or similar drops it into MediaStore; the privileged rescan then parses it).
4. Correlate the parse with `libimagecodec.quram.so` in the target process maps (previous section).

```bash
$ file IMG-2025-02-10.jpeg
TIFF image data ...
$ exiftool IMG-2025-02-10.jpeg | grep "Opcode List"
Opcode List 1 : [opcode 23], [opcode 23], ...
```

## Quram DeltaPerColumn plane-bounds overflow (OOB add primitive)

**When to use:** Target is a Samsung build whose Quram processes a DNG you can deliver. Unpatched: firmware before the April 2025 patch. Stage-3 images expose only planes 0–2.

Actions:

1. Build the DNG with three opcode lists. Quram copies Adobe's API and applies lists at three decode stages.
2. In list 3 (Stage-3), set `DeltaPerColumn` (opcode ID 11) parameters to `plane=5125`, `planes=5123`.
3. Exploit the parser's arithmetic: it computes `opcode_last_plane = image_planes + opcode_planes` instead of `plane + count`, and never validates the resulting range against the image.
4. Confirm the write offset lands where you intend: `plane_index * 2 bytes/pixel` → plane 5125 ⇒ offset `0x2800` bytes from the raw pixel buffer.
5. Keep each delta value small and precise (e.g. `0x6666` as a 16-bit float) — this is a controlled *add*, not a smash. Use it to corrupt descriptor fields first, then to zero and then to write exact values.
6. Verify against the image plane count before shipping: any `plane` value ≥ the true plane count is out of bounds by construction.

## Heap shaping under Scudo

**When to use:** You need deterministic adjacency between the Stage-3 raw pixel buffer and the Stage-3 `QuramDngImage` descriptor so the plane overflow flips descriptor fields instead of random heap state.

Preconditions: rooted lab device, matching firmware build, heap layout is build-specific — re-derive it per build.

Actions:

1. Target the 0x30-byte size class (0x40-byte chunk spacing). These objects share it:
   - `QuramDngImage` descriptors for Stage 1/2/3.
   - `QuramDngOpcodeTrimBounds`.
   - Vendor `Unknown` opcodes (ID ≥ 14, including ID 23).
2. Spray Stage-1 `Unknown(23)` opcodes (20,000 entries) to fill 0x30 chunks that will later be freed.
3. Free them in Stage 2 and land a new `QuramDngImage` in the freed region.
4. Free 240 Stage-2 `Unknown(23)` entries, then have Stage 3 immediately allocate its `QuramDngImage` plus a new raw pixel buffer of the same size so both reuse those exact spots.
5. Run one crafted `TrimBounds` opcode first in list 3 so it allocates an extra raw pixel buffer before Stage-2 state is released. This guarantees *raw pixel buffer ➜ `QuramDngImage`* adjacency.
6. Add 640 more `TrimBounds` entries with `minVersion=1.4.0.1`. The dispatcher skips them, but their backing objects stay allocated and become primitive targets.
7. Corrupt `QuramDngImage.bottom`/`right` with 480 malformed `DeltaPerColumn` operations so later opcodes treat huge coordinates as in-bounds.

## Vendor "Unknown" opcodes as attacker-controlled heap

**When to use:** You need a writable, contiguous, attacker-supplied blob large enough to hold a JOP chain and a command string.

Preconditions: vendor opcode IDs with the high bit set (e.g. ID 23) on the target firmware.

Actions:

1. Note the semantics: high-bit vendor IDs make the interpreter *allocate* the structure but *skip execution*.
2. Use `Unknown(23)` entries in opcode lists 1 and 2 as scratchpads for payload bytes.
3. Place the JOP chain at offset `0xf000` and the shell command at offset `0x10000` relative to the raw buffer.
4. Keep one of these objects for the final stage: list 3 still treats it as an opcode, so hijacking its vtable is enough to begin executing attacker data.

## Bogus MapTable objects and ASLR bypass

**When to use:** You hold a linear write primitive and need full addresses inside the sprayed opcode region without a native memory-disclosure API.

Actions:

1. Note the size relationship: `MapTable` objects are larger than `TrimBounds`, so the layout corruption must land before the parser reads `MapTable` parameters out of bounds.
2. Partially overwrite a `TrimBounds` vtable pointer with a crafted `MapTable` substitution table.
3. In the table, map the low 2 bytes from a neighbouring `TrimBounds` vtable to the `MapTable` vtable. Only the low bytes differ across supported Quram builds, so one 64 KB lookup table covers seven firmware versions and every 4 KB ASLR slide.
4. Patch the remaining `TrimBounds` fields (`top`, `left`, `width`, `planes`) so the object behaves like a valid `MapTable` when executed.
5. Execute the fake opcode over zeroed memory. Because the substitution-table pointer actually references another opcode's vtable, the output bytes are leaked low-order addresses from `libimagecodec.quram.so` or its GOT.
6. Run additional `MapTable` passes to convert the 2-byte leaks into offsets toward gadgets such as `__ink_jpeg_enc_process_image+64`, `QURAMWINK_Read_IO2+124`, `qpng_check_IHDR+624`, and libc's `__system_property_get` entry.

## JOP ➜ system() transition inside com.samsung.ipservice

**When to use:** Gadget pointers and the command string are staged in the opcode spray and the write primitive is live.

Actions:

1. Issue a final wave of `DeltaPerColumn` writes adding `0x0100` at offset `0x22` of the Stage-3 `QuramDngImage`. This shifts its raw-buffer pointer by `0x10000` so it now points at your command string.
2. Let the interpreter execute the tail of the 1040 `Unknown(23)` opcodes.
3. The first corrupted entry has its vtable replaced with the forged table at offset `0xf000`, so `QuramDngOpcode::aboutToApply` resolves `qpng_read_data` (the 4th entry) out of the fake table.
4. The chained gadgets load the `QuramDngImage` pointer, add `0x20` to reach the raw-buffer pointer, dereference it, copy the result into `x19`/`x0`, then jump through GOT slots rewritten to `system`.
5. Because the raw-buffer pointer now equals your string, the final gadget runs `system()` in the context of `com.samsung.ipservice` — full read/write on the gallery, ability to drop new media.

## Allocator variants: jemalloc vs Scudo

**When to use:** Your confirmed layout does not reproduce on the target device.

Actions:

1. Determine the device allocator. Scudo has a disabled quarantine, so 0x30-byte freelist reuse is deterministic. jemalloc requires size-class control via tile/subIFD sizing.
2. Rebuild the payload family for that allocator: the two families differ in opcode-block ordering, but share the same logical chain.
3. Keep the chain constant across both: `DeltaPerColumn` bug ➜ `MapTable` zero/write ➜ bogus vtable ➜ JOP.

## 0-click DD+/EAC-3 decoding path (CVE-2025-54957)

**When to use:** Target is Pixel 9 / modern messaging stack. Google Messages hands incoming RCS/SMS audio to the Dolby Unified Decoder (UDC) in `/vendor/lib64/libcodec2_soft_ddpdec.so` *before* the user opens the message — audio codecs are part of the 0-click surface.

Parse constraints (drive your bit-level crafting):

- Each DD+ syncframe has up to 6 blocks; each block can copy up to `0x1FF` bytes of attacker-controlled skip data into a skip buffer (≈ `0x1FF * 6` bytes per frame).
- The skip buffer is scanned for the `EMDF` syncword (`0xX8`) + `emdf_container_length` (16b) + variable-length fields. `emdf_payload_size` is parsed with an unbounded `variable_bits(8)` loop.
- EMDF payload bytes are allocated inside a custom per-frame "evo heap" bump allocator, then copied byte-by-byte from a bit-reader bounded by `emdf_container_length`.

Actions:

1. Craft an EMDF frame with a huge `emdf_payload_size` (via the `variable_bits(8)` encoding) so allocator padding wraps into a small chunk. The allocator does `total_size += (8 - total_size) % total_size` with no wrap detection; values near `0xFFFFFFFFFFFFFFF9..FF` shrink to a tiny `total_size` on AArch64.
2. Set `emdf_container_length` to your desired overflow length, capped by the total skip-data budget (`0x1FF * 6`).
3. Put the overflow bytes in the EMDF payload. The copy loop still uses the logical `payload_length` from `emdf_payload_size`, so attacker bytes overwrite evo-heap data past the undersized chunk.
4. Shape the per-frame evo heap so the small allocation sits before the target structures inside the decoder's static buffer (≈693 KB) or dynamic buffer (≈86 KB), each allocated once per decoder instance.
5. Optionally set `emdf_container_length > skipl` to read back the corrupted region: `emdf_container_length` larger than `skipl` makes EMDF parsing read past initialized skip bytes (OOB read), which after metadata corruption leaks the corrupted region back to you and validates the exploit.

## AOSP DNG SDK MapTable plane-interval wrap

**When to use:** You are auditing or fuzzing AOSP's DNG SDK (`dng_opcode_MapTable::ProcessArea`), not necessarily the Quram target.

Actions:

1. Inspect the plane loop bound. The vulnerable code bounds it with `plane < Plane() + Planes()`.
2. Both DNG fields are attacker-controlled `uint32` values, so the computed exclusive end can wrap *below* the starting plane.
3. Recognize the pattern. The public fix never materializes that end and instead compares the distance travelled from the start:

```
const uint32 planeStart = fAreaSpec.Plane();
const uint32 planeCount = fAreaSpec.Planes();
const uint32 bufferPlanes = buffer.Planes();
for (uint32 plane = planeStart;
```

4. Audit every other opcode for the same `start + count`, `offset + length`, and `firstPlane + planes` idioms before clipping against image/tile bounds.
5. Rule out false negatives: a comparison against the destination size does **not** repair an already-wrapped end. Use checked arithmetic (distance-from-start form or overflow-safe add) instead.
6. Note the different primitive from the Quram bug: this is a wrapped loop bound producing OOB access, not the Quram `plane + count` miscomputation.

## Exercising proprietary Skia codecs

**When to use:** You want a fuzzing harness that reaches the same `SkCodec`/`SkAndroidCodec` path used by `BitmapFactory` on a specific firmware.

Preconditions: build against the exact firmware libraries — OEM codec availability and ABI are build-specific. `SkCodecFuzzer` links against that firmware's `libhwui.so` (older: `libskia.so`).

Actions:

1. Push the harness and the seed to the device.
2. Run once with the guard-page allocator (`libdislocator`) and heap-operation logging (`-l`). Short heap overreads/writes are much easier to detect this way.
3. Always re-run interesting cases with `-d` (the default Android allocator): it produces a different layout, so a crash may exist in only one of the two.
4. For coverage fuzzing, keep separate corpora per firmware and per format.
5. Preserve parse-valid structure while mutating: container directories, tile offsets, opcode-list lengths, and checksums stay valid; mutate semantic dimensions and ranges instead.
6. Deduplicate with the guarded allocator first, then confirm on the target build with its production allocator before calling a crash reachable or exploitable.

```bash
adb push loader seed.img /data/local/tmp/
adb shell 'LIBC_HOOKS_ENABLE=1 /data/local/tmp/loader -l -i /data/local/tmp/seed.img'
adb shell '/data/local/tmp/loader -d -i /data/local/tmp/seed.img'
```

## Delivery and privilege notes

**When to use:** Planning the end-to-end path from "attacker sends a file" to "privileged process executes attacker bytes".

Actions:

1. Prefer 1-click delivery over zero-click: the victim only has to tap "download". The file lands in MediaStore; the privileged OEM indexer rescan then parses it.
2. Keep a JPEG-looking name for a DNG payload (extension mismatch is preserved through MediaStore).
3. Assume the parsing process, not the chat client, holds the privileges: full gallery read/write, ability to drop new media.
4. Enumerate every MediaStore-reachable parser as remotely reachable if you can convince the target to save media — vision widgets, wallpapers, AI résumé features, thumbnailers, listing queries.
5. Track where privilege ends. On the audio path the decode happens in the mediacodec sandbox; that is the boundary you still have to cross.
6. Re-verify after every firmware update; Samsung's fix landed in the April 2025 patch, and AOSP's MapTable fix removed the wrapped-end pattern.
