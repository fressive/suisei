# Protected Management Frames (802.11w / PMF) — Field Playbook

## PMF Mechanics and Trust Boundary

**When to use:** Before testing deauth/disassoc or client-eviction tooling against a WLAN, establish whether the target negotiates 802.11w. PMF-capable targets silently drop unauthenticated management frames, producing false "attack succeeded" results.

| Element | Behavior | Assessment impact |
|---|---|---|
| Unicast robust mgmt frame | Body protected with pairwise cipher (PTK/GTK context already established) | Forged deauth rejected after keys installed |
| Group-addressed robust mgmt frame | Protected with IGTK + BIP (IPN replay window) | Broadcast deauth/disassoc rejected |
| Negotiated beacon protection | BIGTK | Beacon forgery blocked; separate capability from PMF |
| Beacons, most discovery | Unprotected | Beacon spoofing still viable |
| Auth/assoc handshake | Unprotected (pre-key) | Handshake-state attacks remain viable |
| Control frames (ACK/RTS/CTS) | Unprotected | CTS/ACK abuse, resource exhaustion remain viable |
| RF jamming | Out of band | Not addressed by PMF at all |
| Valid-key insider (legit AP/client) | In scope of cipher | PMF provides no defense |

**Actions**

1. Read the target's negotiated protection state per association, not from the AP config alone.
2. Treat any pre-association frame (beacon, probe, auth, assoc) as unprotected regardless of the PMF capability bit.
3. Treat post-association frames as protected only after the PTK/IGTK are installed at the STA.
4. Expect the classic PMF drop to present as: injected frame sent, no `Reason Code` response, client stays associated, AP state unchanged.
5. Do not infer "no effect" from a failed deauth alone — verify the client remains associated and the AP never observed the frame.

**Note on negotiation:** PMF is a negotiated protection option layered on WPA2-Personal, WPA2-Enterprise, or WPA3. It is not a distinct SSID authentication method. WPA3 mandates it; WPA2 may advertise it optional (capable) or required (MFPR). Enabling PMF on a WPA2 network does **not** convert PSK to SAE and does **not** protect pre-association frames.

## Determine PMF Capability of a Target

**When to use:** First action of any WLAN assessment where deauth, disassoc, or client-eviction tooling is planned, or when the client refuses association.

**Actions**

1. Capture association traffic with a monitor-mode adapter.

```bash
sudo airmon-ng start wlan0
sudo airmon-ng check
sudo airmon-ng start wlan0
aiwmon
```

2. Read the RSNIE of the target AP for the A-MFPR / A-MFPR bits.

```bash
sudo airodump-ng -a wlan0mon
```

3. Confirm from the STA's perspective during association, and check the negotiated state in the client/supplicant output.

```bash
iw dev wlan0mon link
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf -dd
```

4. Interpret results:

| Observation | Meaning |
|---|---|
| RSNIE lacks A-MFPR and A-MFPR | PMF not supported |
| A-MFPR set | PMF optional (capable) |
| A-MFPR + A-MFPR absent but MFP required by peer | Association fails on non-PMF client |
| Supplicant reports `ptk=... igtk=...` after association | Post-assoc frames are protected |
| Assoc succeeds, no IGTK in key install | PMF not active for this session |

5. When scanning for vulnerable peers, note that PMF state is per-association; an AP advertising capability does not guarantee the current client negotiated protection.

## Compare Protected vs Unprotected Behavior in a Lab

**When to use:** To validate that your injection tooling behaves as expected and to prove PMF effectiveness to a client, build a controlled WPA2 network with PMF required, then repeat with PMF optional and disabled.

**Actions**

1. Create a WPA2 network with PMF required on a lab AP (hostapd with `ieee80211w=2`).

```bash
cat > /etc/hostapd/hostapd-pmf.conf <<'EOF'
interface=wlan0
driver=nl80211
ssid=pmf-lab
hw_mode=g
channel=6
wpa=2
wpa_passphrase=labpassphrase123
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
ieee80211w=2
EOF
sudo hostapd /etc/hostapd/hostapd-pmf.conf
```

2. Connect a client and confirm PMF negotiated.

```bash
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/pmf.conf -dd
```

```ini
# /etc/wpa_supplicant/pmf.conf
network={
    ssid="pmf-lab"
    psk="labpassphrase123"
    ieee80211w=2
}
```

3. Repeat the same injection with PMF required, optional, and disabled, recording client behavior each time.

```bash
sudo airmon-ng start wlan0
sudo airodump-ng -a wlan0mon
sudo aireplay-ng -0 1 -a <BSSID> wlan0mon
sudo airodump-ng -c wlan0mon
```

4. Switch the lab AP between modes without changing the SSID or PSK:

```bash
# ieee80211w=2  -> PMF required (MFPR)
# ieee80211w=1  -> PMF optional (capable)
# ieee80211w=0  -> PMF disabled
```

**Preconditions:** Requires hostapd with `ieee80211w` support (hostapd 2.x with the `ieee80211w` build option), a hostapd-supported chipset, and a driver supporting 802.11w (mac80211 with `CONFIG_IEEE80211W=y`).

5. Expected results matrix:

| Mode | Injected deauth result |
|---|---|
| PMF required | Frame ignored by client; association persists |
| PMF optional, PMF-negotiated client | Frame ignored; association persists |
| PMF optional, non-PMF client | Frame processed; client disconnects |
| PMF disabled | Frame processed; client disconnects |

## Verify PMF Protections at the Key Level

**When to use:** When you need objective confirmation that IGTK/BIP or BIGTK is active, or when a client disconnects and you suspect the failure is authentication-related rather than a gap in your tooling.

**Actions**

1. Inspect the installed keys after association.

```bash
iw dev wlan0 station dump
sudo wpa_cli -i wlan0 status
sudo wpa_cli -i wlan0 list
```

2. Capture the 4-way handshake and EAPOL frames to observe key installation.

```bash
sudo airodump-ng -w pmf_handshake.pcapng -c wlan0mon
```

3. Look for the following in the capture:

```bash
tshark -r pmf_handshake.pcapng -Y 'eapol' -V
```

4. Interpret:

| Indicator | Conclusion |
|---|---|
| Message 3/4 carry IGTK and IPN | BIP replay protection active |
| `IGTK` present, `IPN` nonzero | Group-addressed robust frames protected |
| BIGTK negotiated | Beacon protection active (separate capability) |
| No IGTK in Message 3 | PMF not active despite advertised capability |
| IPN counter increments per group frame | Receiver-side replay window enforced |

## Test What PMF Does Not Cover

**When to use:** When the client is PMF-protected and deauth/disassoc is the wrong vector, pivot to pre-association, control-frame, or medium-level techniques.

**Actions**

1. Target pre-association frames — beacons and probes carry no protection.

```bash
sudo aireplay-ng -9 -b <target_ip> -a <BSSID> wlan0mon
```

2. Spoof the AP as seen by clients, including BSSID and beacon content.

```bash
sudo airbase-ng -a <BSSID> -h <evil_mac> --essid "<target_ssid>" -0 -f 10 wlan0mon
```

3. Attempt association-state abuse in the window before PMF keys are installed.

```bash
sudo airodump-ng -c wlan0mon
sudo aireplay-ng -1 0 -a <BSSID> -e <target_ssid> wlan0mon
```

4. Probe control-frame handling and parser/state-machine robustness, which PMF does not govern.

```bash
sudo airodump-ng -c wlan0mon
# flood ACK/RTS/CTS and deauth variants aimed at parser edge cases
sudo aireplay-ng -3 -b <BSSID> wlan0mon
```

5. Test whether an MFPR network remains reachable under medium-level interference.

```bash
# measure channel utilization while associating clients
sudo airodump-ng -c wlan0mon
```

**Expected outcomes on an MFPR network:** connection setup may still be aborted repeatedly, jamming still works, and parser/state-machine bugs are still exploitable. These are the correct findings for a PMF-protected target when classic deauth is blocked.

## Assess a Client That Refuses Association

**When to use:** When association fails immediately and you must decide whether the cause is PMF enforcement, wrong credentials, or key mismatch.

**Actions**

1. Attempt association with PMF disabled while the AP requires it.

```bash
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/nopmf.conf -dd
```

2. Attempt with PMF required.

```bash
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/pmf.conf -dd
```

3. Attempt with PMF optional to allow either peer setting.

```bash
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/anypmf.conf -dd
```

```ini
# /etc/wpa_supplicant/anypmf.conf
network={
    ssid="pmf-lab"
    psk="labpassphrase123"
    ieee80211w=1
}
```

4. Interpret the supplicant log:

| Log signal | Cause |
|---|---|
| `NO_AP_PROTECTED` | AP refused; PMF capability mismatch |
| `IEE80211w: PMF required but not supported` | Local client policy vs AP requirement |
| `PREAUTH handshake failed` | Credentials/PSK mismatch, not PMF |
| `WPA: 4-way handshake failed` | Key/PMF negotiation failure during handshake |

## Clean Up the Lab

**Actions**

1. Stop the AP and release the monitor interface.

```bash
sudo killall hostapd
sudo airmon-ng stop wlan0mon
sudo airmon-ng stop wlan0
```

2. Remove generated configuration and captures.

```bash
rm -f /etc/hostapd/hostapd-pmf.conf /etc/wpa_supplicant/pmf.conf /etc/wpa_supplicant/anypmf.conf /etc/wpa_supplicant/nopmf.conf
rm -f pmf_handshake.pcapng
```
