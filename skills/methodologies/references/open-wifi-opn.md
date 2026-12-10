# Open Wi-Fi (OPN) — Field Playbook

OPN = Open System Authentication, no 802.11 data confidentiality. The association handshake authenticates nobody, and no pairwise key is derived. Captured 802.11 data frames are readable as-is; only the FCS offers any integrity (error detection only — no sender authentication, no replay protection).

## Preconditions

| Need | Requirement | Verify |
|---|---|---|
| Legal | Written authorization covering the SSID/BSSID and any client devices on it | — |
| Adapter | Chipset with monitor mode + managed mode; injection optional | `iw list` shows `Supported interface modes: monitor` |
| Drivers | `rtl8187`/`rt2800usb` (AWUS036NHA), `ath9k`/`ath10k` (AWUS036ACH), `rtl8812au` | `iw list` |
| Firmware | Vendor blobs for `rtl8812au`; `firmware-atheros` | `dmesg \| grep -i firmware` |
| Host tools | `hostapd`, `dnsmasq`, `iproute2`, `wpasupplicant`, `tcpdump`, `wireshark-cli` | `hostapd -v` |
| Client side | `wpa_supplicant` ≥ 2.7 for OWE comparison | `wpa_supplicant -v` |
| Root | CAP_NET_ADMIN / CAP_NET_RAW for monitor mode, `CAP_NET_ADMIN` for AP mode | `sudo -v` |

## Distinguish OPN from OWE, WEP and WPA2

**When to use:** Before touching a "passwordless" SSID. OWE and OPN look identical to a casual client (no shared secret), but OWE derives a per-station key and is not decryptable on air. Conflating them wastes effort and misleads the client.

1. Put the adapter into monitor mode and scan:

```bash
sudo airmon-ng start wlan0
sudo airodump-ng mon0
```

2. Read the security fields from the scan output and map them:

| Observation in `airodump-ng` / `iw dev wlan0 scan` | Meaning | Decryptable on air? |
|---|---|---|
| No `RSN:` or `WPA:` block at all | OPN (Open System, `auth_algs=1`) | Yes — frames are plaintext |
| `RSN` present, `Key management: OWE` / `SUITE_B_192` | WPA3-OWE | No — per-station key |
| `RSN` present, `PSK`/`WPA2` | WPA2-Personal | No |
| `WEP` flag | Legacy WEP | Only with captured IVs and cracking |
| `KEY MGT: NONE` from client `wpa_supplicant` log | OPN association | n/a |

3. Confirm from the client side what it negotiated (read the supplicant's own log):

```bash
sudo wpa_supplicant -i wlan0 -c wpa_supplicant.conf -dd 2>&1 | grep -Ei 'key_mgmt|OWE|SUITE_B|Open System|wpa:|rsn:'
```

4. Cross-check AP-side config when you control the AP (`hostapd` logs one line per station):

```bash
grep -E 'wpa=|wpa_key_mgmt|auth_algs|rsn_pairwise' /etc/hostapd/hostapd.conf
sudo journalctl -u hostapd | grep -i 'authentication\|wpa='
```

## Associate to an OPN network as a client

**When to use:** You need IP-layer reachability into an OPN network (DHCP, captive portal, web admin) rather than just passive capture.

1. Create a supplicant config with **no** key management:

```bash
cat > /etc/wpa_supplicant/wpa_supplicant.conf <<'EOF'
network={
    ssid="target-ssid"
    key_mgmt=NONE
    disable_scan_offload=1
}
EOF
```

2. Bring the interface up and associate:

```bash
sudo ip link set wlan0 up
sudo wpa_supplicant -B -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf
sudo iw dev wlan0 link
```

Expected in `iw dev wlan0 link`: `Connected to <bssid>`, and **no** `WPA:`/`RSN:` generation lines.

3. Obtain an address. OPN provides no encryption for the association, but DHCP is still needed:

```bash
sudo dhclient -v wlan0
ip -4 addr show wlan0
```

4. Confirm the radio link really is unencrypted by capturing your own traffic — see next technique.

## Capture unencrypted 802.11 data from an OPN BSS

**When to use:** Highest-value OPN technique. There is no handshake to crack and no key to derive: any data frame is readable immediately, including other clients' traffic.

1. Create a monitor-mode capture interface on a **second** adapter (or the same one you are not using for association):

```bash
sudo airmon-ng start wlan1
sudo iw dev wlan1 set type monitor
sudo ip link set wlan1 up
sudo airodump-ng --write opn_capture mon1
```

2. Or capture straight to pcap with the filter tuned to the target BSS:

```bash
sudo tcpdump -i mon1 -s 0 -w opn_capture.pcap 'ether host 11:22:33:44:55:66'
```

3. Or with `tshark`, live:

```bash
sudo tshark -i mon1 -Y 'wlan.bssid == 11:22:33:44:55:66 && wlan.fc.type_subtype == 0x0008' -T fields -e frame.time -e wlan.sa -e wlan.da -e wlan.qos.tid
```

4. If the adapter supports injection-free monitor capture only, prefer `airpcap` (Windows) or `dumpcap` (Linux):

```bash
sudo dumpcap -i mon1 -w opn_capture.pcap
```

5. Read the capture with no key material supplied — this is the point:

```bash
tshark -r opn_capture.pcap -Y 'http || dns || tcp' -T fields -e ip.src -e ip.dst -e http.host -e dns.qry.name
```

6. Expect to see, in cleartext on the air: DHCP offer (`bootp.option`), DNS queries, HTTP requests/responses, ARP, and any protocol that skips TLS. TLS sessions appear as encrypted payloads and stay encrypted — the radio link is only one hop.

## Stand up an OPN lab AP

**When to use:** Reproduce an OPN exposure safely: build a controlled unencrypted BSS, join it from another adapter, and validate your own detection/capture tooling. Association is the only thing this provides — DHCP, routing and captive portal are separate components.

1. Confirm the AP adapter is in managed mode and on a fixed channel:

```bash
sudo iw dev wlan1 set type managed
sudo iw dev wlan1 set channel 6
```

2. Write the hostapd config for a plain OPN BSS. `wpa=0` disables WPA entirely; `auth_algs=1` restricts to Open System Authentication:

```bash
cat > /etc/hostapd/hostapd-opn.conf <<'EOF'
interface=wlan1
driver=nl80211
ssid=opn-lab
hw_mode=g
channel=6
beacon_int=100
auth_algs=1
wpa=0
ieee80211n=1
ht_capab=[SHORT-GI-20]
EOF
```

3. Start the AP and watch station associations in the log:

```bash
sudo hostapd /etc/hostapd/hostapd-opn.conf -t -f &
sudo journalctl -f | grep -i 'IEEE 802.11\|STA \|AP-ENABLED'
```

4. `airbase-ng` alternative when hostapd is unavailable (needs two adapters: one AP, one monitor/injector). `-n` selects Open System Authentication:

```bash
sudo airmon-ng start wlan1
sudo airbase-ng -e opn-lab -n -B 100 -C 6 wlan1
```

5. Provide DHCP and NAT as separate components:

```bash
cat > /etc/dnsmasq-opn.conf <<'EOF'
interface=wlan1
dhcp-range=10.77.0.10,10.77.0.100,255.255.255.0,12h
dhcp-option=3,10.77.0.1
address=/10.77.0.1/24
EOF
sudo dnsmasq -C /etc/dnsmasq-opn.conf --no-daemon &
sudo sysctl -w net.ipv4.ip_forward=1
sudo iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
sudo iptables -A FORWARD -i wlan1 -o eth0 -j ACCEPT
```

6. Join from a second adapter and verify the association is unauthenticated:

```bash
sudo wpa_supplicant -B -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf
sudo iw dev wlan0 link
sudo tcpdump -i wlan0 -s 0 -w lab.pcap
```

7. Optional: add a captive portal to reproduce the "login page" UX that makes OPN feel gated. The portal controls IP access only — the radio hop stays plaintext regardless.

```bash
sudo python3 -m http.server 8080 --directory /opt/portal
sudo iptables -t nat -A PREROUTING -i wlan1 -p tcp --dport 80 -j DNAT --to 10.77.0.1:8080
```

## Detect rogue and evil-twin APs advertising a duplicate SSID

**When to use:** Assess whether an OPN SSID is being impersonated, or whether a second, attacker-controlled AP of the same SSID exists on the network.

1. Scan repeatedly and record every BSSID seen for the target SSID:

```bash
for i in $(seq 1 10); do sudo iw dev wlan0 scan | grep -A2 "SSID: target-ssid" >> scans.txt; sleep 5; done
sort -u scans.txt
```

2. Compare the candidates on the fields that reveal tampering:

| Field | Legit AP | Suspicious twin |
|---|---|---|
| BSSID | Stable | Different, stable over time |
| Channel | Stable | Different channel, often hopping |
| `beacon_int` | Typical (100) | Very low (e.g. 1–10) to win association races |
| Signal | Consistent | Stronger than the legit AP (nearby) or fluctuating |
| OUI | Vendor-consistent | Anomalous / randomized locally-administered MAC |
| RSN/WPA fields | Identical across beacons | Missing or altered on one BSSID |

3. Automate the beacon comparison:

```bash
sudo tshark -i mon0 -Y 'wlan.ssid == "target-ssid"' -T fields -e wlan.bssid -e wlan_mgt.fixed.beacon_int -e wlan_mgt.tag.measure.beacon.interval -e wlan.rsn.akms.type
```

4. Confirm the twin is attracting clients: compare client counts per BSSID.

```bash
sudo airodump-ng mon0
```

5. Note the OPN-specific twist: because there is no shared secret, a twin does not need to crack anything. It only needs to win the beacon race or deauth the honest AP. Client-side isolation (802.11w/management frame protection) is impossible on an OPN BSS.

## OPN attack-surface notes

**When to use:** Writing up findings and prioritizing remediation for an OPN finding.

| Exposure | Detail | Boundary that still holds |
|---|---|---|
| Radio-link confidentiality | All 802.11 data frames on the OPN BSS are plaintext to any nearby station | TLS/SSH/VPN payloads stay encrypted end-to-end |
| Client association spoofing | OPN authenticates nobody; anyone can associate and compete for DHCP/IP | DHCP snooping + switch port security (outside 802.11) |
| Duplicate-SSID injection | No credential to steal, so evil-twin attacks need no cracking | Client-side SSID pinning, 802.11w (needs WPA-capable BSS) |
| Management-frame attacks | Unprotected management frames (deauth/disassoc) are always permitted | None on OPN — this is the structural weakness |
| Downgrade of protected BSS | Attacker can advertise the same SSID with no security to steer users to OPN | Enterprise 802.11R/802.11w and client policy |
| Frame integrity | FCS detects transmission errors only — no sender authentication, no replay protection | Application-layer MAC/TLS |
| Captive portal ≠ encryption | Portal gates IP access; radio frames remain readable in range | TLS/HTTPS |

## Report-ready conclusion template

**When to use:** Closing an engagement note on an OPN finding.

- BSSID / SSID / channel observed, with the scan artifact that proves absence of an RSN/WPA IE.
- Confirmation it is OPN and **not** WPA3-OWE, with the client-side `key_mgmt` evidence.
- Number of distinct clients observed in cleartext on the radio hop (from passive capture, no decryption step).
- Clear statement that the finding is scoped to the radio hop, and that TLS/VPN traffic was verified encrypted in the same capture.
- Recommendation set: WPA2/WPA3-Enterprise or WPA3-Personal with 802.11w, client-side 802.11w enforcement, SSID non-broadcast where appropriate, and monitoring for duplicate BSSIDs advertising the same SSID.
