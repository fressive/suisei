# WPA3-Personal / SAE Field Playbook

## Why SAE changes the attack surface

WPA3-Personal replaces WPA2's shared-PMK model with Simultaneous Authentication of Equals (SAE), a password-authenticated key exchange derived from Dragonfly. Two peers that share a password never exchange the PMK itself; each side maps the password plus context (SSID, peer MACs, optional password identifier) into a secret group element, exchanges fresh random commits (scalar + element), and both arrive at the same shared secret. Confirm frames prove the transcript matched, and the derived PMK feeds the ordinary 4-way handshake.

Consequences for an operator:

| Property | Effect on your testing |
| --- | --- |
| Eavesdropper cannot replay captured commits to test guesses offline | A raw handshake capture is not a crackable "PMK hash" like WPA2 |
| Forward secrecy | Compromising the PMK later does not decrypt old traffic |
| Active peer can still guess online | Weak passwords remain the primary weakness |
| Implementation quirks remain | Downgrade, transition mode, side channels, non-constant-time compares |
| PMF is mandatory for SAE-only APs | Unprotected deauth frames should be ignored by compliant clients |

Never assume "WPA3 = unbreakable". Enumerate the exact AKM suites (RSN-SAE, RSN-SAE-H2E, transition WPA2-PSK), the PMF policy, and the client's fallback behaviour before drawing conclusions.

## Preconditions and lab baseline

Required before any SAE work:

- `hostapd` and `wpa_supplicant` built with SAE support (2.7+). Confirm the build:
  ```bash
  hostapd -vv | grep -i -E 'sae|config_sae'
  wpa_supplicant -v
  ```
- Kernel `mac80211`/`nl80211` with SAE-capable driver; verify the AP/STA mode advertises SAE:
  ```bash
  iw list | grep -A 40 'Supported interface modes'
  ```
  Look for `SAE` next to `AP` and `STA`.
- Two adapters with monitor + AP/STA capability. Confirm:
  ```bash
  iw dev wlan0 info
  iw dev wlan1 info
  ```
- Regulatory domain unlocked and set:
  ```bash
  rfkill unblock wlan0
  iw dev wlan0 set channel 6
  ```
- Radio offload disabled if the driver misbehaves:
  ```bash
  modprobe -r mac80211_hwsim 2>/dev/null; modprobe mac80211_hwsim radios=2
  ```

Tooling: `hostapd`, `wpa_supplicant`, `wpa_cli`, `hostapd_cli`, `tcpdump`, `iw`, `airmon-ng`, `sae-crack-suite` (vanhoefm) for offline verification of SAE captures, optional `hcxpcapngtool` for capture conversion, `aireplay-ng` for deauth testing.

## Identify SAE posture of a target AP

**When to use:** first action against any client or AP that claims WPA3; determines which of the later techniques apply.

1. Put the interface in monitor mode and let the capture settle.
   ```bash
   airmon-ng start wlan0
   ```
2. Dump the association and RSN information elements from beacons/probe responses.
   ```bash
   tshark -i wlan0mon -Y 'wlan.fc.type_subtype == 0x8 || wlan.fc.type_subtype == 0x5' -V 2>/dev/null | grep -i -E 'AKM|wpa|RSN|SAE|MFP|Group cipher|Pairwise'
   ```
3. Record, per AP: SSID, BSSID, beacon RSN AKM list, `RSN Capabilities` PMF bits (0 = not supported, 1 = optional, 2 = required), pairwise/group ciphers, and whether the network is transition mode (both `00-0F-AC:8` PSK and `00-0F-AC:8` SAE present).

| Observed AKM / capability | Meaning | Next technique |
| --- | --- | --- |
| SAE only, PMF required | Correct WPA3-Personal | Test PMF enforcement and password strength |
| SAE + PSK, PMF optional | Transition mode | Test downgrade to WPA2 |
| SAE + PSK, PMF required | Hybrid with strict PMF | Test client fallback |
| PSK only | Not WPA3 | Standard WPA2 attack surface |

## Stand up a WPA3-SAE lab AP without WPA2 fallback

**When to use:** controlled validation of your own tooling, SAE element modes, and PMF enforcement — before touching a live target.

1. Write the AP config. `wpa=2` with `wpa_key_mgmt=SAE` advertises RSN-SAE only; `ieee80211w=2` makes PMF mandatory; `sae_require_mfp=1` forbids HnP when MFP is required.
   ```
   interface=wlan0
   driver=nl80211
   ssid=SAELAB
   hw_mode=g
   channel=6
   ieee80211n=1
   ieee80211ax=1
   wmm_enabled=1
   country_code=US
   beacon_int=100
   wpa=2
   wpa_key_mgmt=SAE
   rsn_pairwise=CCMP
   ieee80211w=2
   sae_require_mfp=1
   sae_pwe=1
   sae_password=correct-horse-battery-staple
   ```
2. Start the AP with debug output so the negotiated element mode and peer MAC are visible.
   ```bash
   hostapd -t -d /etc/hostapd/wpa3-sae.conf
   ```
   Debug lines to confirm: `SAE: Using H2E`, `SAE: Peer MAC`, `wlan0: STA <mac> IEEE 802.11w: authenticated`.
3. Watch the association table.
   ```bash
   hostapd_cli -p /var/run/hostapd -i wlan0 all_sta
   ```
4. Change the SAE password or any option, then reload:
   ```bash
   kill -HUP $(cat /var/run/hostapd.pid)
   ```

## Join a WPA3-SAE network as a managed client

**When to use:** validate client behaviour, capture a real SAE exchange, and exercise client-side downgrade handling.

1. Write the supplicant config.
   ```
   ctrl_interface=/var/run/wpa_supplicant
   update_config=1
   country=US
   network={
       ssid="SAELAB"
       key_mgmt=SAE
       psk="correct-horse-battery-staple"
       ieee80211w=2
       sae_pwe=1
       scan_ssid=1
   }
   ```
   `psk` is the SAE password; `sae_password` is not a valid supplicant keyword. To exercise a password identifier, use `sae_password_id=<id>` alongside the password.
2. Start the supplicant.
   ```bash
   wpa_supplicant -D nl80211,wext -i wlan1 -c /etc/wpa_supplicant/wpa3.conf -d
   ```
3. Read back the negotiated state — this is the authoritative client-side fingerprint.
   ```bash
   wpa_cli -i wlan1 status
   ```
   Capture: `ssid`, `wpa_state=COMPLETED`, `Authentication type=SAE`, `Group cipher=CCMP`, `sae_pwe`, `sae_require_mfp`, `ieee80211w` capability of the peer.
4. Apply edits without restarting.
   ```bash
   wpa_cli -i wlan1 reconfigure
   wpa_cli -i wlan1 list_networks
   ```

## Capture the SAE exchange

**When to use:** before any offline analysis; the SAE frames and the following 4-way handshake must be in the same capture for candidate validation.

1. Capture management frames on the client interface (interface names may shift after `airmon-ng`).
   ```bash
   tcpdump -i wlan1 -e -s 0 -U -w sae-lab.pcap 'ether proto 0x888e'
   ```
2. Re-run the association to regenerate fresh SAE commits (SAE is per-association, so each join gives new randomness).
   ```bash
   wpa_cli -i wlan1 reassociate
   ```
3. Confirm the capture contains the SAE commit/confirm exchange and the 4-way handshake.
   ```bash
   tshark -r sae-lab.pcap -Y 'wlan.fixed.auth.alg == 3 || wlan.fixed.auth.alg == 4 || wlan.fc.type_subtype == 0x0c' -T fields -e frame.number -e wlan.fixed.auth.alg -e wlan.sa.element_id
   ```
4. Keep the raw file for the offline step; no decryption key is required for the SAE phase.

## Test the SAE element mode (H2E vs HnP)

**When to use:** when a target or client behaves inconsistently, or to confirm both code paths are exercised; HnP and H2E have different derivation inputs and different cost.

| `sae_pwe` | Modes offered | Notes |
| --- | --- | --- |
| 0 | HnP and H2E | Default; peer picks |
| 1 | H2E only | Strongest; use to test HnP fallback |
| 2 | HnP only | Legacy path; IEEE 802.11w–capable peers may refuse |
| 3 | HnP and H2E, but MFP required for H2E | Used by some vendors for transition networks |

1. Force H2E on the AP side and confirm the peer still associates:
   ```bash
   sed -i 's/^sae_pwe=.*/sae_pwe=1/' /etc/hostapd/wpa3-sae.conf
   kill -HUP $(cat /var/run/hostapd.pid)
   ```
2. Force HnP and observe rejection or fallback:
   ```bash
   sed -i 's/^sae_pwe=.*/sae_pwe=2/' /etc/hostapd/wpa3-sae.conf
   kill -HUP $(cat /var/run/hostapd.pid)
   ```
3. Read the result from the client, which always reports its own choice:
   ```bash
   wpa_cli -i wlan1 status | grep -E 'sae_pwe|sae_require_mfp|wpa_state'
   ```
4. In the AP debug log, expect the explicit mode line and the peer MAC that participates in the derivation:
   ```bash
   grep -i -E 'SAE|element|h2e|hnp' /var/log/hostapd.log | tail -50
   ```

## Test downgrade to WPA2 (transition mode)

**When to use:** the client or network advertises both PSK and SAE; the realistic attack is a passive client that silently accepts the weaker suite.

1. Build a transition-mode AP: both AKMs, PMF optional.
   ```
   wpa=2
   wpa_key_mgmt=WPA-PSK SAE
   wpa_psk=transitionpass123
   rsn_pairwise=CCMP
   ieee80211w=1
   sae_password=correct-horse-battery-staple
   ```
2. Configure a client that prefers WPA2 and verify it connects without SAE:
   ```
   network={
       ssid="SAELAB"
       key_mgmt=WPA-PSK
       psk="transitionpass123"
       ieee80211w=1
       scan_ssid=1
   }
   ```
3. Prove the weak path works, then confirm the client-visible authentication type:
   ```bash
   wpa_cli -i wlan1 status | grep -E 'Authentication type|Group cipher|wpa_state'
   ```
   `Authentication type=WPA2-PSK` on a WPA3-capable network is the finding.
4. Confirm a strict client refuses to fall back — it must not associate via PSK:
   ```
   network={
       ssid="SAELAB"
       key_mgmt=SAE
       psk="correct-horse-battery-staple"
       ieee80211w=2
   }
   ```
5. Rogue-AP variant: run a personal AP advertising the same SSID with WPA2-PSK and PMF disabled, then watch whether a victim's client roams to it.
   ```
   wpa=2
   wpa_key_mgmt=WPA-PSK
   wpa_psk=transitionpass123
   rsn_pairwise=CCMP
   ieee80211w=0
   ```
   Detection on the victim side: `wpa_cli -i wlan1 status` shows `Authentication type=WPA2-PSK` or `BSSID` differing from the legitimate AP while `ssid` matches.
6. Report the downgrade as a client-side or network-configuration weakness; it is not a break of the SAE crypto.

## Verify PMF enforcement against unprotected deauthentication

**When to use:** on any SAE-only network with `ieee80211w=2`; an unprotected deauth must be ignored by the client.

1. Note the client's state before the test:
   ```bash
   wpa_cli -i wlan1 status | grep -E 'wpa_state|bssid'
   ```
2. Send a burst of unprotected deauthentication frames from a second adapter.
   ```bash
   airmon-ng start wlan1
   aireplay-ng -0 10 -a <AP_BSSID> wlan1mon
   ```
3. Immediately re-check; a compliant client stays associated and reconnects on its own:
   ```bash
   wpa_cli -i wlan1 status | grep -E 'wpa_state|bssid'
   ```
   `wpa_state=COMPLETED` with the same BSSID means PMF blocked the injection. A drop to `DISCONNECTED`/`SCANNING` indicates PMF is optional or absent.
4. Confirm at the AP end that the client never actually deauthenticated.
   ```bash
   hostapd_cli -p /var/run/hostapd -i wlan0 all_sta
   ```
5. Repeat with a client configured for optional PMF to establish the baseline behaviour that PMF is doing work:
   ```
   network={
       ssid="SAELAB"
       key_mgmt=SAE
       psk="correct-horse-battery-staple"
       ieee80211w=1
   }
   ```

## Offline dictionary verification of a captured SAE exchange

**When to use:** after you have a capture and want to answer "was this password weak?" — SAE removes the classic offline PMK check, but a captured association still yields verifiable candidates.

Preconditions, both mandatory:
- The capture contains the SAE commit/confirm exchange **and** the subsequent 4-way handshake (the 4-way handshake supplies the PMK against which candidates are checked).
- You have `sae-crack-suite` installed and a wordlist.

1. Capture the full association on the client interface as described in the capture section.
   ```bash
   tcpdump -i wlan1 -e -s 0 -U -w sae-capture.pcap 'ether proto 0x888e'
   ```
2. Re-associate to force fresh SAE randomness, then stop the capture.
   ```bash
   wpa_cli -i wlan1 reassociate
   ```
3. Run the candidate verification against the capture.
   ```bash
   sae-crack-suite -w /usr/share/wordlists/rockyou.txt sae-capture.pcap
   ```
   Accepts `.pcap` and `.pcapng`; convert if needed:
   ```bash
   editcap sae-capture.pcap sae-capture.pcapng
   ```
4. Interpret results:
   | Output | Meaning |
   | --- | --- |
   | Password found | Weak password; report as a credential finding, not a crypto break |
   | No valid password, wrong handshake | Re-capture with the 4-way handshake included |
   | No valid password, full handshake | Password is strong for the wordlist; move to online guessing |

5. Online guessing (the residual attack SAE does not remove): try candidate passwords against a controlled AP or a client you own, one at a time, and watch the association result. For a live, authorised target, keep the attempt rate low and log every attempt.

## Probe implementation and side-channel weaknesses

**When to use:** when the crypto path looks sound but you still need a finding; these are vendor/implementation defects, not protocol breaks.

1. Identify the stack and versions from the peer's software or your own lab images.
   ```bash
   hostapd -vv
   wpa_supplicant -v
   ```
2. Check whether the SAE scalar/secret comparison is done in constant time — a non-constant-time compare leaks the number of matching bytes of the password element. Instrument the library under test with a timing harness, or fuzz the compare path with a debugger breakpoint on the comparison routine; a per-character timing gradient is the finding.
3. Check password-identifier handling. Identifier-based lookup must not allow a wrong identifier to be treated as a match; exercise a client with an identifier set and a wrong identifier:
   ```
   network={
       ssid="SAELAB"
       key_mgmt=SAE
       psk="correct-horse-battery-staple"
       sae_password_id=2
       ieee80211w=2
   }
   ```
4. Check for a missing "SAE requires MFP" enforcement: if an AP offers HnP to a peer that cannot do MFP, a downgrade to the older derivation is possible.
   ```bash
   wpa_cli -i wlan1 status | grep -E 'sae_require_mfp|sae_pwe'
   ```
5. Check whether the AP or client accepts an association with the wrong AKM (PSK offered against an SAE-only AP, or vice versa). Attempt with `key_mgmt=WPA-PSK` against the SAE-only lab AP and confirm it is rejected:
   ```bash
   wpa_supplicant -D nl80211,wext -i wlan1 -c /tmp/psk-only.conf -d
   ```

## Evidence collection checklist

Per target, capture and store:

| Item | Command / source |
| --- | --- |
| Beacon/probe RSN IEs, AKM list, PMF bits | `tshark -i wlan0mon -V \| grep -i -E 'AKM\|RSN\|Group cipher'` |
| Client's negotiated state | `wpa_cli -i wlan1 status` |
| AP's view of the station | `hostapd_cli -p /var/run/hostapd -i wlan0 all_sta` |
| Full management-frame capture | `tcpdump -i wlan1 -e -s 0 -U -w <name>.pcap 'ether proto 0x888e'` |
| Suite and PMF verdict | `wpa_cli -i wlan1 status \| grep 'Authentication type'` |
| Deauth resistance result | `wpa_cli -i wlan1 status \| grep wpa_state` before/after injection |

## Findings that matter most, in order

1. Weak or reused SAE password (still guessable online, and verifiable from a captured association).
2. Transition-mode / downgrade acceptance of WPA2-PSK, or a rogue personal AP winning the client.
3. PMF optional or absent while SAE is advertised, enabling deauthentication and session teardown.
4. Forced or accepted HnP element mode instead of H2E.
5. Vendor implementation defects: non-constant-time secret comparison, password-identifier mishandling, missing `sae_require_mfp`.
6. Upgrade path absent: firmware/hostapd version with known SAE defects.
