## Preconditions and lab isolation

**When to use:** Before touching any radio, whenever a rogue AP, deauthentication, or captive-portal test is authorized.

1. Confirm written scope: SSIDs/BSSIDs, channels, client hardware, and the auth technologies in scope.
2. Confirm adapter support and mode:

```
iw list
sudo airmon-ng check
```

3. Confirm tooling: `airmon-ng`, `airodump-ng`, `airbase-ng`, `tshark`/`wireshark`, `hostapd`, `dnsmasq` or `isc-dhcp-server`.
4. Isolate the lab. Run the rogue in a VM or network namespace with only the intended egress. Never place broad `iptables -A FORWARD -j ACCEPT` rules on a production workstation.
5. Keep the test client on a separate SSID/interface from your own management traffic so a rogue gateway cannot capture your own session.
6. Record a baseline: the client's saved-profile list, current association, and DHCP lease state before coercion.

## Build the legitimate baseline profile

**When to use:** First. Every later technique depends on reproducing the exact values the client stores and compares.

1. Identify the legitimate ESS: SSID bytes, all BSSIDs, channels, AKMs, ciphers, PMF (MFPC/MFPR), EAP methods, captive portal, vendor IEs.
2. Survey both bands and save management frames:

```
# Survey both common bands and save management frames for later comparison.
sudo airodump-ng --band abg --write rogue-profile --output-format pcap wlan0mon
```

3. Lock onto the target BSSID's channel and capture long enough for beacons, probe responses, association attempts, and EAPOL:

```
# After choosing the BSSID, capture its channel without losing frames to channel hopping.
sudo airodump-ng --bssid "${AP_BSSID}" --channel "${CHANNEL}" \
--write rogue-profile-focused --output-format pcap wlan0mon
```

4. Summarize advertised identity, channel, RSN suites, and PMF bits per BSS:

```
# Summarize the identity, channel, RSN suites and PMF bits advertised by each captured BSS.
tshark -r rogue-profile-focused-01.cap \
-Y 'wlan.fc.type_subtype == 0x08 || wlan.fc.type_subtype == 0x05' \
-T fields -E separator=/t -E occurrence=a \
-e wlan.bssid -e wlan.ssid -e wlan_radio.channel \
-e wlan.rsn.akms.type -e wlan.rsn.pcs.type \
-e wlan.rsn.capabilities.mfpc -e wlan.rsn.capabilities.mfpr | sort -u
```

5. Full-decode the target BSSID for rates, country code, PHY, WMM, WPS, and vendor IEs:

```
# Decode one target BSSID in full to compare rates, country, PHY, WMM, WPS and vendor IEs.
tshark -r rogue-profile-focused-01.cap -Y \
"wlan.bssid == ${AP_BSSID} && (wlan.fc.type_subtype == 0x08 || wlan.fc.type_subtype == 0x05)" -V
```

6. Read the output correctly: `-E separator=/t` is the portable tab separator; `-E occurrence=a` comma-joins repeated values within a row. AKM/cipher numbers are meaningless without the suite OUI — confirm unfamiliar selectors in the expanded decode.
7. Reproduce only the observed values the test needs. Adding every legacy cipher or EAP method reduces plausibility and can cause rejection before authentication starts.

## Find networks the clients are looking for

**When to use:** When you need the set of SSIDs a station actively probes for, before choosing a lure.

1. List non-empty directed Probe Requests by station and requested SSID:

```
# List non-empty directed Probe Requests by station and requested SSID.
tshark -r rogue-profile-focused-01.cap \
-Y 'wlan.fc.type_subtype == 0x04 && wlan.ssid != ""' \
-T fields -E separator=/t -e wlan.sa -e wlan.ssid | sort -u
```

2. Watch probes live on the fixed channel while keeping the full capture separate:

```
# Watch Probe Requests live on the fixed channel while retaining the complete capture separately.
sudo tshark -i wlan0mon -Y 'wlan.fc.type_subtype == 0x04' \
-T fields -E separator=/t -e frame.time -e wlan.sa -e wlan.ssid
```

3. Note the limits of the signal: a directed probe proves the station is looking for a name — not that the profile is open, that it auto-joins, or that it belongs to the same randomized MAC seen during association. Clients may probe only with wildcards, suppress directed probes unless a hidden profile exists, or randomize their scan MAC.
4. Build the candidate list from: directed probes, hidden-network association traffic, the endpoint/profile inventory, in-scope nearby public networks, and previously observed SSIDs from the same managed devices.
5. Treat KARMA/MANA and Known Beacons as consumers of this list. They do not discover the saved security mode and do not bypass it.

## Match the lure to the saved authentication technology

**When to use:** Before building any rogue. The outcome differs per security family, so pick the page/PoC that matches the saved profile rather than treating all same-name APs as one attack.

| Saved profile | Rogue must reproduce | Obtainable before knowing the credential |
| --- | --- | --- |
| OPN | Exact SSID + compatible radio parameters | Association and the post-association DHCP/DNS/portal surface; no link-layer AP authentication exists |
| OWE | OWE AKM, PMF, any transition partner | Separate encrypted association terminating at the rogue; no password exists to recover |
| WEP | WEP profile and normally the recovered static key | Caffe Latte/Hirte can solicit client traffic; a functional clone needs the WEP key |
| WPA/WPA2-Personal | Matching PSK/AKM/ciphers; a functional clone needs the PSK | NoAP M1/M2 verifier may be captured from a remembered client even with a deliberately wrong PSK |
| WPA3-SAE | SAE, PMF, and the real password for a functional clone | No WPA2-style reusable offline verifier; test transition/fallback and password prompts separately |
| WPA-Enterprise | Enterprise AKM plus an EAP server whose certificate/method the profile accepts | Outer identity and method behavior; accepted tunneled methods may disclose plaintext or challenge-response material per EAP method |
| Passpoint/OpenRoaming | Interworking/HS20 advertisement, realm/domain/RCOI/PLMN match, then expected EAP method | Automatic candidate selection, outer identity, method-specific EAP outcome; SSID need not match (provider-based selection) |
| WPS | Expected registrar/enrollee role and active PIN/PBC ceremony | Enrollment/race behavior; WPS is onboarding, not a clonable security mode |
| DPP | Bootstrap key/configurator authorized by the scanned URI or prior trust | Copied SSID/QR appearance is insufficient; test bootstrap-key privacy, PKEX/backup weaknesses, ownership transfer |
| Wi-Fi Direct | P2P device/service identity, GO negotiation, pairing method | Discovery metadata, pairing downgrade/user-consent behavior, services exposed after joining a rogue GO |
| 802.11s/EasyMesh | Mesh ID plus real SAE/AMPE or DPP onboarding trust | Discovery/tracking data; an unauthenticated lookalike cannot become a trusted mesh peer/controller by copying a name |

**Boundaries that apply to every row:**

- A cloned WPA2/WPA3-Personal AP still requires the valid credential to complete authentication; an Enterprise client should reject a rogue EAP server certificate.
- PMF does not authenticate beacons or an unknown AP. It can remove forged deauthentication as a coercion step once keys exist, but the OPN/OWE/PSK/SAE/EAP decision still governs association.
- 802.11r, 6 GHz, and MLO change roaming and link selection, not the authentication family.
- After association the rogue controls DHCP, DNS, gateway, and any captive portal — that is where selection mistakes become interception or phishing.

## Stand up a minimal open rogue BSS

**When to use:** For OPN lures, client-association variations, and quick proof that a client will pick a same-named open network.

1. Precondition: adapter in monitor mode, `airbase-ng` installed, isolated lab (see Preconditions).
2. Create the BSS:

```
# Create a minimal open rogue BSS.
sudo airbase-ng -a 02:00:00:00:00:01 --essid "Lab WiFi" -c 6 wlan0mon
```

3. Requirement list for any rogue, minimal or full: transmit beacons/probe responses, accept authentication and association, expose a data interface for the resulting virtual BSS.

## Stand up a routed rogue AP

**When to use:** When the test needs DHCP, DNS, gateway, and a captive-portal response — i.e. the post-association surface, not just association.

1. Prefer a maintained framework (hostapd-backed) over hand-rolled scripts for WPA/EAP and modern clients.
2. Preconditions: `hostapd` running in the lab namespace/VM, dedicated data interface, explicit DHCP and DNS services, egress filtering limited to the intended path.
3. Provide the three services explicitly rather than relying on the host's defaults:
   - DHCP: scope matching the legitimate subnet's options (gateway, DNS, lease time).
   - DNS: authoritative answers for the scoped domain plus sinkhole/logging for the rest.
   - Portal: HTTPS page that mimics the expected login flow, serving no real credentials.
4. Firewall: allow only the intended egress from the rogue namespace; do not paste broad `iptables -A FORWARD -j ACCEPT` rules into a production workstation.
5. For Enterprise lures, the EAP server certificate must be issued by a CA the client profile trusts — otherwise the client rejects the rogue at the TLS layer.

## Assessment workflow: change one trust input at a time

**When to use:** Whenever results must be interpretable — i.e. every test answers exactly one question.

1. Profile the legitimate ESS (SSID, BSSIDs, channels, AKMs, ciphers, PMF, EAP methods, captive portal, vendor IEs).
2. Profile the client: saved-network security, directed probes, auto-join behavior, certificate validation, downgrade handling.
3. Choose the matching lure: OPN/OWE, PSK/SAE, Enterprise, captive portal, or a client-association variation.
4. Start with voluntary selection — signal/placement and a client reconnect. Use this to answer the question if it can.
5. Introduce coercion only if voluntary selection does not answer it.
6. Record proof: association trace, presented certificate, DHCP/DNS behavior, portal response.
7. Restore state (next section).

## Evidence capture

**When to use:** At the moment of successful association, before teardown.

1. Keep the association trace and the management-frame capture of the rogue's own BSSID alongside the legitimate baseline.
2. Record the certificate the client accepted from the EAP server.
3. Record DHCP lease response and DNS answer behavior from the rogue.
4. Record the portal HTTP(S) response the client received.
5. Diff the rogue's beacon/probe response against the baseline beacon/probe response:

```
# Compare the rogue's advertised parameters with the legitimate BSS, field by field.
tshark -r rogue-profile-focused-01.cap -Y 'wlan.bssid == 02:00:00:00:00:01' \
-T fields -E separator=/t -E occurrence=a \
-e wlan.ssid -e wlan_radio.channel -e wlan.rsn.akms.type -e wlan.rsn.pcs.type \
-e wlan.rsn.capabilities.mfpc -e wlan.rsn.capabilities.mfpr
```

6. Store captures, portal logs, and DHCP logs with the engagement case ID.

## Restore client state

**When to use:** Immediately after each rogue AP test — before the next one.

1. Stop the rogue AP and confirm the client leaves the rogue BSSID.
2. Remove every saved test profile added during the test (rogue SSID variants, captive-portal entries, Passpoint/HS20 entries).
3. Verify the client returns to the legitimate service: same BSSID, valid association, expected DHCP lease and DNS.
4. Confirm no residual traffic routes through the rogue namespace and that any portal certificate/CA you injected is removed from the client store.
5. Reset the adapter to managed mode:

```
sudo airmon-ng stop wlan0mon
sudo airmon-ng start wlan0
```
