# Wi-Fi PCAP Analysis Field Playbook

## Enumerate Observed Networks (BSSIDs)

**When to use:** You have a capture file and need the list of networks, BSSIDs, channels, and security types observed before attacking or decrypting anything.

**Preconditions:** `pcap`/`pcapng` file open in Wireshark; Wireshark's `wlan` dissector enabled (default).

1. Open the capture in Wireshark.
2. Select **Wireless → WLAN Traffic** from the menu.
3. Read each row as one wireless network: BSSID, SSID, channel, and the security/authentication column.
4. Cross-check the count of networks against `wlan.bssid` presence:

```
tshark -r file.pcap -Y "wlan.bssid" -T fields -e wlan.bssid -e wlan.ssid -e wlan_radio.channel -e wlan_mgt.fixed.auth_alg -e wlan_mgt.fixed.auth_alg.type | sort -u
```

| Field | Meaning |
|---|---|
| `wlan.bssid` | BSSID of the transmitting access point |
| `wlan.ssid` | Network name (may be hidden, still present in frames) |
| `wlan_radio.channel` | Radio channel |
| `wlan_mgt.fixed.auth_alg.type` | Open/WEP/WPA/WPA2 indication |

5. Prioritize WPA/WPA2-PSK networks with a captured four-way EAPOL handshake for key recovery.

## Crack WPA/WPA2-PSK with Aircrack-ng

**When to use:** The capture contains a complete four-way EAPOL handshake for a WPA/WPA2-PSK network and you need the pre-shared key to decrypt traffic or authenticate.

**Preconditions:**
- Aircrack-ng installed and executable.
- A **usable** four-way EAPOL handshake in the capture (all four EAPOL frames, message 2 must contain a non-zero MIC); captures with missing/replayed frames fail.
- A candidate wordlist.

1. Confirm the handshake is present and target the correct BSSID:

```
tshark -r file.pcap -Y "eapol" -T fields -e wlan.bssid -e wlan.sa -e eapol.type
```

2. Run Aircrack-ng with the wordlist and the BSSID:

```
aircrack-ng -w pwds-file.txt -b file.pcap
```

3. Read the result: on a match, Aircrack-ng prints the recovered pre-shared key along with the SSID.
4. Reuse the recovered key and SSID to configure Wireshark's 802.11 decryption keys (see **Decrypt 802.11 Traffic**).
5. If the handshake is incomplete, capture more traffic (associate a client and force a reauth) rather than guessing.

## Hunt Leaked Data in Beacon / Management Side Channel

**When to use:** You suspect the SSID or beacon-side-channel fields are being used to smuggle data (custom elements, vendor-specific IEs, or crafted SSID strings).

**Preconditions:** Capture containing management frames; for non-broadcast SSIDs, the SSID is matched per BSSID.

1. Start with a broad byte search across the SSID string:

```
wlan contains "NAMEofNETWORK"
```

2. Narrow to the exact SSID field:

```
wlan.ssid == "NAMEofNETWORK"
```

3. Dump the candidate field values for manual review:

```
tshark -r file.pcap -Y "wlan.ssid" -T fields -e wlan.bssid -e wlan.ssid
tshark -r file.pcap -Y "wlan.tag" -T fields -e wlan.bssid -e wlan.tag.number -e wlan.tag.length -e wlan.tag.data
```

4. Inspect the frames of the matching BSSID for suspicious strings, encoded blobs, or vendor IEs with unexpected lengths.

## Identify Unknown MAC Addresses Inside a Network

**When to use:** You need to find stations (clients) inside a known wireless network that are not on the approved device list.

**Preconditions:** Capture with enough frames to see station traffic; `wlan` dissector active.

1. Interpret the core fields:
   - `wlan.ta` — transmitter address (the actual sender of the frame).
   - `wlan.addr` — hardware address field, whose meaning depends on frame type (DA/RA/SA/BSSID).
   - `wlan.fc` / `wlan.fc.type_subtype` — frame control and type/subtype values.

2. Apply the broad filter for data traffic from a specific transmitter, excluding beacons/probe responses and broadcast:

```
((wlan.ta == e8:de:27:16:70:c9) && !(wlan.fc == 0x8000)) && !(wlan.fc.type_subtype == 0x0005) && !(wlan.fc.type_subtype ==0x0004) && !(wlan.addr==ff:ff:ff:ff:ff:ff) && wlan.fc.type==2
```

| Excluded value | Excludes |
|---|---|
| `wlan.fc == 0x8000` | Beacon frames |
| `wlan.fc.type_subtype == 0x0005` | Probe response |
| `wlan.fc.type_subtype == 0x0004` | Probe request |
| `wlan.addr == ff:ff:ff:ff:ff:ff` | Broadcast destination |
| `wlan.fc.type == 2` | Data frames only |

3. Subtract known/approved addresses by adding negative terms:

```
&& !(wlan.addr == 5c:51:88:31:a0:3b)
```

4. Enumerate candidate stations and their traffic volume:

```
tshark -r file.pcap -Y "wlan.fc.type==2 && wlan.ta" -T fields -e wlan.ta -e wlan.addr | sort | uniq -c | sort -rn
```

5. Scope the unknown MAC to specific application protocols:

```
wlan.addr == <MAC address> && (ftp || http || ssh || telnet)
```

6. Note: the `ftp`/`http`/`ssh`/`telnet` filters only match when Wireshark can dissect the decrypted payload — decrypt first or these stay empty.

## Decrypt 802.11 Traffic

**When to use:** You have the pre-shared key (or PMK/transient key) and want to read plaintext traffic from the capture.

**Preconditions:**
- Wireshark built with `wlan` decryption support (standard desktop builds).
- For WPA/WPA2: the **EAPOL four-way handshake must be present** in the capture plus the correct SSID and passphrase.
- For WPA3: the connection's **PMK** is required for per-connection decryption.

1. Open **Edit → Preferences → Protocols → IEEE 802.11**.
2. Click **Edit** next to **Decryption Keys**.
3. Set the key type to match the network:
   - `wpa-pwd` — SSID + plaintext passphrase (most common for WPA/WPA2-PSK).
   - `wpa-psk` — 64-hex-digit raw PMK.
   - `wep` — WEP key.
4. Enter the values:
   - **Key type**: `wpa-pwd`
   - **Pre-shared key**: the recovered passphrase
   - **SSID**: the exact network name (including case and whitespace)
5. Click **OK**, then **OK** to apply preferences.
6. Verify decryption took effect — decrypted data frames should resolve to higher-layer protocols:

```
tshark -r file.pcap -o "uat:80211_keys:\"wpa-pwd\",\"SSID\",\"passphrase\"" -Y "wlan.fc.type_subtype == 0x0800" -T fields -e frame.number -e ip.src -e ip.dst -e _ws.col.Protocol
```

7. If frames stay unresolved: confirm the handshake is fully captured, confirm the SSID string matches byte-for-byte, and confirm the key type matches the network's negotiated cipher (TKIP vs CCMP is fine for `wpa-pwd`).
8. For TLS/application-layer decryption after Wi-Fi decryption, apply the TLS keys step in the Wireshark tricks procedure (SSL/TLS → Pre-Master-Secret log).

## Keyless/Handshake-Free Decryption Hints

**When to use:** The handshake is missing and a normal WPA/WPA2 passphrase key will not decrypt the capture.

**Preconditions:** Knowledge of the transient key (TK) or the PMK for the specific connection.

| Situation | Required key | Notes |
|---|---|---|
| WPA/WPA2-PSK | Passphrase/PMK + SSID + handshake | Standard path |
| WPA/WPA2, handshake absent | Transient key (TK) | Avoids the handshake requirement |
| WPA3 | PMK for that connection | Per-connection decryption only |

1. Supply the transient key in the IEEE 802.11 Decryption Keys table when the handshake is unavailable.
2. Re-run the verification filter from **Decrypt 802.11 Traffic** to confirm payload dissection.

## Quick Triage Checklist

| Goal | Filter / command |
|---|---|
| Networks seen | `tshark -r file.pcap -T fields -e wlan.bssid -e wlan.ssid \| sort -u` |
| Handshake present | `tshark -r file.pcap -Y "eapol" -T fields -e wlan.bssid -e eapol.type` |
| SSID string search | `wlan contains "NAMEofNETWORK"` |
| Exact SSID match | `wlan.ssid == "NAMEofNETWORK"` |
| Unknown station | `(wlan.ta == <MAC>) && wlan.fc.type==2 && !(wlan.addr==ff:ff:ff:ff:ff:ff)` |
| Station app traffic | `wlan.addr == <MAC> && (ftp \|\| http \|\| ssh \|\| telnet)` |
| PSK crack | `aircrack-ng -w pwds-file.txt -b file.pcap` |
| Decrypted protocol check | `tshark -r file.pcap -Y "wlan.fc.type_subtype == 0x0800" -T fields -e _ws.col.Protocol` |
