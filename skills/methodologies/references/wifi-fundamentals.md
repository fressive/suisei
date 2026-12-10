# Wi-Fi Fundamentals — Field Playbook

## Five-Stage Connection Model

**When to use:** Map any observed attack to the connection stage it targets before running tools.

| Stage | Frames / artifact | Typical attack surface |
|---|---|---|
| Discovery | Beacon, Probe Request/Response | Evil Twin, hidden-SSID leakage, spoofed beacon |
| Authentication + Association | Auth, Assoc Req/Resp, SAE/OWE params | Rogue AP, deauth flood, association-request parsing bugs |
| Key establishment | EAPOL 4-way, SAE, 802.1X/EAP | WPA2 offline crack, KRACK, WPS, Rogue AP vs PSK |
| Protected data | Data frames, Protected bit, PN/GTK | FragAttacks, replay, group-key abuse, client isolation |
| Beyond AP | DHCP/DNS/routing, VLAN, portal | DNS spoof, captive portal, insider lateral movement |

Rule: Wi-Fi encryption covers the radio hop only. TLS/SSH/VPN still required past the AP.

## Regulatory Domain and Channel Control

**When to use:** Before any transmit/injection work; missing channels are usually policy, not failure.

1. Confirm the domain matches the physical location. Never set an arbitrary country to unlock TX.
2. Read active restrictions.
3. Read PHY band/channel/mode support.

```bash
iw reg get
iw phy phy0 info
```

- One radio hears one channel. Channel hopping finds APs but will miss most short handshakes — pin the channel before capturing an EAPOL exchange.
- DFS channels: AP performs CAC and leaves on radar; a card may tune passively but refuse active TX.
- 6 GHz (6E/7) requires compatible radio/driver/capture tooling; discovery may arrive via RNR on another band. Legacy open and WPA2-transition modes are not permitted; PMF required; SAE uses H2E.
- Channel width (20/40/80/160) changes which frequencies a sensor must receive. A sensor locked to the primary 20 MHz sees management frames but can miss data spread wider.

## Passive Inventory (airodump-ng)

**When to use:** First survey to build an AP/client map before choosing an attack path.

1. Put the interface in monitor mode (see hardware page).
2. Survey 2.4 + 5 GHz APs and clients.

```bash
sudo airodump-ng --band abg wlan0mon
```

3. Read the AP table columns: `BSSID` (AP radio), `CH`, `ESSID`, `ENC`/`CIPHER`/`AUTH` summary.
4. Read the station table for associated clients and the `Probes` column for unassociated clients probing remembered SSIDs.

Notes:
- Default airodump-ng hop covers 2.4 GHz only; `--band abg` adds 5 GHz. 6 GHz coverage depends on tool release, radio, driver, and local rules.
- Scanner labels like "WPA2/WPA3" hide mixed ciphers, transition mode, and per-BSSID differences. Always confirm from the RSN IE in the capture.
- A "hidden" SSID only blanks the name in beacons; the real name still appears in a directed Probe Request or Association Request. Hiding gives no secrecy.

## Monitor-Mode Capture Evidence

**When to use:** Any wireless finding that must survive scrutiny.

1. Capture from a monitor interface, not a managed one — managed captures arrive decrypted and Ethernet-shaped, hiding BSSID roles, discovery/association frames, and radio metadata.
2. Preserve PCAPNG with both the Radiotap header and the original 802.11 header.
3. Read the capture chronologically per BSSID: Beacon/Probe Response → Authentication → Association Req/Resp → SAE/OWE/EAP/EAPOL → protected data.
4. Check the To DS / From DS bits before interpreting source/destination MAC; a fourth address is expected for mesh/WDS.

- Radiotap is added by the *local receiver*: channel, rate, RSSI, antenna, flags. It was not transmitted by the AP. Treat signal levels as one sensor's observation.
- Protected bit = link-layer protection only; it says nothing about how the key was established or whether the payload inside is TLS.
- Sequence number, fragment number, Retry flag and Protected bit drive the replay/fragmentation/queued-frame attack surface.

## 802.11 Frame Taxonomy

**When to use:** Deciding whether a forged frame is worth sending.

| Type | Purpose | Security note |
|---|---|---|
| Management | Beacons, probes, auth, assoc, deauth, disassoc, action | Some protectable by PMF; pre-association frames unauthenticated |
| Control | ACK, RTS, CTS | Small, time-critical, not fully covered by WPA data encryption |
| Data | ARP/IP/EAPOL payload | Protected bit selects encrypted parsing |

- Control-frame forgery (forged CTS/Duration) and RF interference are a separate surface from password cracking.
- Management frames end in Information Elements (channel, rates, country, SSID, mobility domain, RNR, MLO, vendor). Malformed IEs are a firmware/driver bug class — parse before trusting the sender.
- Protected networks describe themselves in the RSN IE: group cipher, pairwise ciphers, AKM suites, PMF capability/mode. Compare the beacon RSN IE against the client's Association Request to see offered vs. selected.

## Building a Lab AP and Joining It

**When to use:** Reproduce the advertised security mode before attacking it.

1. Pick a mode: OPN, WEP, WPA/TKIP, WPA2-PSK, WPA3-SAE, OWE, or WPA-Enterprise. WPS is an enrollment option on a protected AP, not a data cipher.
2. `nmcli` for ordinary client profiles; `wpa_supplicant` when you need exact AKM/EAP settings; `hostapd` for a controlled AP.
3. Use Linux interface/connection controls to bring the interface up and attach.

- If the chosen portable setup is a compatible rooted Android device, take the Nexmon monitor/injection branch. Support depends on the exact chipset, firmware, and device combination — it is not a generic requirement.

## Key Hierarchy

**When to use:** Understanding what a captured handshake does and does not give you.

1. Human credential → PMK: WPA2-Personal uses PBKDF2 over passphrase + SSID (256-bit PMK). The passphrase is never transmitted.
2. Other PMK origins: WPA3-SAE = password-authenticated key exchange; OWE = unauthenticated DH; WPA-Enterprise = per-session material from EAP method + auth server.
3. Install: EAPOL four-way handshake derives the per-relationship Pairwise Transient Key.

| Key | Purpose |
|---|---|
| KCK | Authenticate EAPOL messages (MIC) |
| KEK | Wrap/distribute key material |
| TK | Protect unicast data |
| GTK | Shared broadcast/multicast key — readable by any authorized client |
| IGTK | PMF integrity for group-addressed robust management frames (BIP) |
| BIGTK | Protect negotiated beacon content |

- PTK = f(PMK, ANonce, SNonce, both MACs). A captured WPA2 handshake gives an offline verifier: a guessed passphrase yields a candidate PMK/PTK and therefore a candidate M2/M3 MIC to check. Passive SAE/OWE capture does **not** yield that verifier, because the PMK also depends on fresh secret values.
- Any client holding the GTK is inside the group trust boundary — still requires application authentication and client isolation.
- CCMP/GCMP use a packet number with the temporal key. Key-reinstallation or state-reset bugs cause PN reuse, which is exploitable even though the cipher itself is not broken.
- PMF does not protect beacons, control frames, or RF energy; it blocks classic forged post-association deauthentication only.

## Security Family Triage

**When to use:** After recon, route the target to the correct attack page.

| Family | Link established | Data protection | Key distinction |
|---|---|---|---|
| OPN | No link-layer credential | None | Portal may gate IP access; radio traffic still plaintext |
| WEP | One static shared key | RC4, 24-bit IV | Broken key construction, integrity, replay |
| WPA/TKIP | PSK or 802.1X → PMK | TKIP/RC4 | Transitional legacy, not equivalent to CCMP |
| WPA2-Personal | Shared PSK/PMK | Usually CCMP | Captured EAPOL/PMKID verifies guesses offline |
| WPA3-Personal | SAE password-authenticated | CCMP/GCMP | Passive capture gives no WPA2-style offline verifier |
| OWE | Unauthenticated DH | CCMP/GCMP | Blocks passive readers, does not authenticate the AP |
| WPA2-Enterprise | 802.1X/EAP + auth server | Normally CCMP-128 | Depends on EAP method, server-cert validation, RADIUS, authorization |
| WPA3-Enterprise | 802.1X/EAP + auth server | Modern RSN cipher, PMF required | Suite B-192 is a distinct AKM; "WPA3-Enterprise" ≠ 192-bit mode |

- WEP/TKIP/CCMP/GCMP = data protection. PSK/SAE/OWE/802.1X-EAP = how trust is established. Never say "WPA2 is vulnerable" without naming the actual defect (weak password, WPS, unpatched client).
- WPS and DPP/Easy Connect are provisioning paths; a WPS weakness discloses a strong WPA2 passphrase by attacking onboarding.

## Client Selection and Roaming

**When to use:** Explaining why a client joined a rogue AP or why a roam was accepted.

1. Client-side policy removes candidates whose security mode mismatches the saved profile, then scores the rest on signal, band, user/MDM policy, metering, vendor logic.
2. A stronger rogue signal influences scoring but must not override a required WPA mode or an Enterprise server certificate — verify it did not.
3. Within an ESS the client may roam to another BSSID; assess the whole mobility domain, not one BSSID.

| Feature | Role | Security note |
|---|---|---|
| 802.11k | Neighbour/radio measurements | Reduces scanning; not proof of identity |
| 802.11v | Network-suggested BSS transition | Client keeps final decision |
| 802.11r (FT) | Roaming key hierarchy | Avoids full EAP/SAE on the new AP; extends key state across APs/controllers |
| FILS | Lower initial auth latency | May use ERP key material |
| MLO (Wi-Fi 7) | One logical device over several links | Key state spans affiliated links |

- Suggestion mechanisms improve performance; they are not authentication.

## Attacker Position Taxonomy

**When to use:** Before writing any finding, state what the attacker controls. Most contradictory claims resolve here.

| Position | Capability | Ceiling |
|---|---|---|
| Passive observer | Receives radio frames | Reads OPN traffic and metadata; cannot decrypt a correct OWE link |
| Unauthenticated active peer | Transmits beacons, probes, malformed frames | Tests pre-association state; holds no network keys |
| Rogue AP | Controls one end of the victim's radio link; supplies DHCP, DNS, gateway, portal | Still must satisfy victim profile PSK, SAE, or Enterprise cert checks |
| Authenticated client | Knows own pairwise keys, usually the BSS group key | LAN, group-key, client-isolation tests; insider position |
| Compromised AP / controller / RADIUS path | Infrastructure state access | Influences authorization, roaming keys, VLAN assignment |
| Local admin / physical access to client | Reads saved profiles, private keys, supplicant config | Endpoint threat model, not a remote Wi-Fi vuln |

- OWE stops passive eavesdroppers but not an active Evil Twin.
- WPA3 protects a strong SAE exchange from passive guessing; it says nothing about services behind a malicious gateway.

## Assessment Checklist

- Label every observed MAC as AP, client, authenticator, or authentication server.
- Record ESSID, BSSID, band, primary channel, width, PHY generation per cell in the target ESS.
- Preserve beacon/probe-response IEs; classify AKM, pairwise/group cipher, PMF, WPS, transition-mode policy from them.
- Capture the full sequence: discovery → auth → association → key exchange/EAP → DHCP/IPv6 → application traffic.
- Distinguish pre-association, associated-but-unauthenticated, and fully authorized client states.
- State which secrets are shared vs. per-client, and which stage the test targets.
- Fix the required attacker position: passive range, active injection, network membership, wired access, or compromised infrastructure.
- Route each discovered family to its dedicated page and report protocol-specific evidence rather than the scanner's ENC/AUTH label.
