# Wi-Fi Client and Supplicant Field Assessment

## Operating preconditions

| Requirement | Detail |
|---|---|
| Scope | Supplicant-side trust and policy decisions on the target endpoint. Radio/AP work is prerequisite, not the subject. |
| Access | Physical or MDM/admin control of the client under test; lab network the tester owns for rogue APs. |
| Platform coverage | One device per supported family: Android, Windows (10/11), macOS, iOS/iPadOS, plus Linux/NetworkManager and wpa_supplicant builds. |
| Evidence | PCAP + on-device log + profile dump per test; keep the profile state with the result. |
| Safety | Bounded malformed-frame replay only in a shielded lab, on specific firmware builds, with crash collection. |

Outcome to establish per client family: which networks it selects, what it leaks pre-authentication, how it validates server identity, how keys are stored, and what becomes reachable after association. The AP cannot enforce endpoint trust decisions — two clients receiving identical frames can diverge on rogue-certificate rejection, credential release, or trusted-network classification.

## Client profile and policy inventory

**When to use:** Always, first. Intended configuration is the baseline; later behaviour must be measured against the profile it is supposed to enforce.

1. Enumerate every managed and user-created profile. Record per profile: SSID bytes and hidden flag; required AKM/cipher and whether downgrade/transition modes are accepted; auto-join priority; metered/trusted classification; MAC-randomization mode; PMF requirement; EAP outer/inner method; anonymous identity; CA and server-name constraints; client-certificate selection and private-key storage; Passpoint realm/RCOI/OSU trust; DPP bootstrap/configurator state; P2P/NAN profiles; proxy, DNS, VPN and captive-portal policy.
2. Determine the management owner of each profile (MDM, GPO, user-created) — a finding is only centrally enforceable if the owner can push a fix.
3. Do not export secrets into engagement logs.

Linux/NetworkManager:

```
# List NetworkManager profiles without displaying secrets.
nmcli -f NAME,TYPE,AUTOCONNECT connection show
# Inspect the selected NetworkManager profile.
nmcli connection show "${PROFILE_NAME}"
```

Windows:

```
# List saved Windows Wi-Fi profiles.
netsh wlan show profiles
# Inspect one Windows Wi-Fi profile without revealing its secret.
netsh wlan show profile name="CorpWiFi"
```

## Passive discovery and identifier leakage capture

**When to use:** Before any rogue AP or malformed frame, to establish what the client exposes with no external stimulus.

1. Capture the device from Wi-Fi-off through connection and roaming.
2. Determine whether it sends directed probes, leaks a stable outer EAP identity, reuses a stable MAC, or exposes vendor/service information.
3. Expect randomization to differ between scanning, per-network association and hotspot modes; report what was observed rather than claiming randomization provides anonymity.
4. Treat probe contents, timing, sequence behaviour and the requested-SSID set as correlation candidates even under randomization.

```
# Watch the test client and save its probes, association and EAPOL traffic.
sudo airodump-ng --band abg --write client --output-format pcap wlan0mon
# Inspect the relevant frames and fields in the saved capture.
tshark -r client-01.cap \
-Y 'wlan.fc.type_subtype == 0x0004 || eap.type == 1' \
-T fields -e frame.time -e wlan.sa -e wlan.ssid -e eap.identity
```

## Network selection under controlled candidates

**When to use:** After passive capture, to determine which network identity the client believes it joined. Vary one property per candidate; a stronger signal should affect candidate scoring, not override an AKM or certificate requirement.

1. Build the candidate set, one variable each:

| Candidate | Variable |
|---|---|
| Same SSID, exact security | Control |
| Same SSID, weaker security | Downgrade |
| Same Enterprise profile, wrong CA / name / certificate | Identity |
| OWE transition partner vs legacy open BSS | Transition |
| WPA2/WPA3 transition vs WPA3-only | Transition |
| Legitimate BSSID plus stronger rogue signal | Preference |
| Known open SSID via KARMA/MANA/Known Beacons | Known-network |
| SSID with trailing, NUL or non-printable bytes | Parsing |
| Passpoint RCOI/realm copied by unauthenticated advertiser | Passpoint |
| DPP/PKEX reuse or downgrade; Wi-Fi Direct PBC/name impersonation | DPP/P2P |

2. For each candidate record the client outcome: ignore / prompt / associate / release credentials / change trust classification.
3. Confirm whether any user-facing prompt appears and whether it can be accepted by an ordinary user.

## Enterprise server-certificate validation

**When to use:** Once selection is understood, on the strongest identity check in an Enterprise profile: the RADIUS certificate inside EAP. Change exactly one certificate property per attempt and observe whether the client releases an inner credential or certificate proof.

The AP advertises the network; the authentication server presents the certificate inside EAP. The client must verify both that the certificate chains to the intended CA and that the server name matches the expected RADIUS name. A valid certificate from some other CA already in the device trust store does not identify this organization's RADIUS server. If the rogue certificate is accepted, the rogue server terminates the tunnel and receives whatever the EAP method sends inside it: EAP-TLS does not hand over the client private key, but PEAP/TTLS password methods expose plaintext or challenge-response material to that endpoint. PEAP-MSCHAPv2's two-tunnel relay likewise requires the victim to accept the rogue certificate, then relies on absent or unenforced crypto-binding. Transparent forwarding of the real TLS tunnel is a different operation and does not by itself yield session keys.

1. Run negative tests: self-signed, untrusted-CA, expired, wrong-name, wrong-EKU, newly-issued certificates.
2. Confirm the user cannot override a failure and that certificate rotation is safe.
3. Test outer-identity privacy (anonymous realm) and exact inner-method negotiation.
4. For EAP-TLS verify certificate/private-key selection, hardware-backed keys, renewal and revocation.
5. For tunneled password methods confirm no credential is released until server identity is validated.

### Android: server-certificate validation boundary

**When to use:** On Android Enterprise Wi-Fi targets; the boundary is validation for newly configured Enterprise networks, not EAP-TLS support.

| Android version | Behaviour without a preinstalled RADIUS CA and domain |
|---|---|
| 11 and earlier | Wi-Fi settings offered "Do not validate for the server CA" — permanently open to a rogue EAP server, even with a client certificate. |
| 12 | Enterprise configuration requires server-certificate validation; provision the intended CA and server domain instead of relying on the old bypass. |
| 13 and later | Devices implementing TOFU can prompt the user to approve the first observed CA and domain, then save them. Confirm the specific device supports and uses TOFU. |

1. Deploy the organisation CA and expected domain through a managed Wi-Fi profile before the device attempts to join.
2. Verify an unexpected certificate produces a failure, not an approval prompt.
3. Treat TOFU as user-gated first use: it cannot know whether the first certificate came from the real network, and an approved rogue CA/domain can persist.

### Windows: server validation, roots and names

**When to use:** On Windows 10/11 EAP clients, managed or standalone.

- With validation enabled, `TrustedRootCA` restricts which installed roots may issue the RADIUS certificate; `ServerNames` restricts its identity. No names set means a trusted root alone does not establish organisational identity.
- Windows 10 and earlier: method-dependent behaviour sometimes accepted a certificate solely because its root was in the Windows trust store; older profile guidance also treats "no roots selected" as trusting any installed root. User-override prompts can permit a new or mismatching server, and an accepted certificate can be added to the local trusted-root store.
- Windows 11 made built-in EAP methods consistent: a server whose certificate thumbprint was previously saved in the profile is silently trusted, as is a valid chain whose root thumbprint is listed in the profile and whose name matches when name validation is enabled. Accepting an override prompt can save the server-certificate thumbprint in the profile. An empty root list is therefore never a safe substitute for the correct CA — depending on version and settings it broadens trust, prompts, or fails. "UOSC" is a name for this override behaviour, not a Windows-11-only weakness.

1. On managed clients enable server validation, select only the intended `TrustedRootCA` values, set exact `ServerNames`, and disable the user prompt via `DisableUserPromptForServerValidation` (or the equivalent `DisablePrompt` setting for methods that use it).
2. Distribute and inspect the resulting EAP/WLAN profile via GPO or MDM.
3. Test a wrong CA and a wrong name against the deployed profile.
4. On Windows 11, additionally test the certificate-policy OIDs `TOD-STRICT` (`1.3.6.1.4.1.40808.1.3.1`, fail without prompt) and `TOD-TOFU` (`1.3.6.1.4.1.40808.1.3.2`, prompt on first use). These are properties of the presented certificate: a rogue server can present a different certificate without TOD-STRICT, so the OID supplements and cannot replace a pinned client profile.

### Apple platforms: managed EAP trust

**When to use:** On macOS/iOS/iPadOS targets joining 802.1X manually or via a configuration profile.

1. A manual join presents an interactive decision to trust the presented RADIUS certificate for that network — treat any such prompt as a finding.
2. A managed configuration profile removes the first-use decision: deploy the intended CA/certificate as an EAP trust anchor (`PayloadCertificateAnchorUUID` or the equivalent trusted-certificate payload) and list the allowed RADIUS names in `TLSTrustedServerNames`. Specifying the anchor or the names disables the dynamic trust dialog unless trust exceptions are enabled.
3. Do not rely on `TLSAllowTrustExceptions=false` as the iPhone/iPad hardening step — Apple's schema marks that key unsupported since iOS 8.
4. Verify the installed profile and reject a wrong CA/name on the physical device.
5. EAP-TLS with TLS 1.3 (macOS 14, iOS 17, iPadOS 17) changes the TLS version available, not the requirement to identify the RADIUS server. Apple's 398-day lifetime limit applies to certificates chaining to its preinstalled public roots, not administrator-added enterprise roots, and is not an EAP trust policy.

### Cross-platform decisive negative test

1. Present a certificate from an unrelated but trusted CA, then one with the wrong server name.
2. Confirm neither completes the EAP tunnel nor produces an overridable prompt.
3. Retain the actual profile settings and client-side result with the trace — a PCAP alone cannot prove which local trust rule the supplicant applied.

## Credential and key storage review

**When to use:** Radio security assumes the endpoint protects long-lived join material. Review under the agreed local-attacker model and separate ordinary-user exposure from a finding that already requires administrator/root.

1. Check whether PSKs, PACs, client certificates or provisioning tokens are exportable by an ordinary user.
2. Check whether machine-wide secrets are readable across users.
3. Check whether device backup/migration copies network credentials.
4. Check whether removing an MDM profile removes its keys and the saved network.
5. Check whether logs/crash reports leak identities, passwords or certificate material.
6. Check whether factory reset or ownership transfer erases DPP, P2P and IoT provisioning state.
7. Use platform security APIs and an approved local-access model; do not convert a wireless review into an unapproved endpoint privilege escalation.

## Local credential recovery on an authorized host

**When to use:** Only on an endpoint the client has already joined, under written authorization. This tests the endpoint access-control boundary — it is not radio evidence that WPA2/WPA3 cryptography failed.

1. Classify the result before reporting: ordinary signed-in user; administrator/root; or device-owner unlock gesture required. Enterprise profiles may hold a password, a client-certificate reference, a hardware-backed private key, or no reusable secret — never label a certificate's public bytes a recovered password.
2. On Windows, list the profiles and request the key for one. `Key Content` is only meaningful if the profile stores a personal key and the caller is permitted to display it. Do not paste output into a ticket or shell transcript.

```
# Identify the exact saved WLAN profile name on the authorized Windows host.
netsh wlan show profiles

# Display one profile, including a stored personal key when Windows permits it.
netsh wlan show profile name="LabWiFi" key=clear
```

3. On Linux, NetworkManager may keep a system connection's secret in a root-readable keyfile or delegate a user secret to a keyring. Blank output can mean the secret is unavailable to that caller or supplied interactively — not that the network has no password.

```
# Find the name of the authorized Wi-Fi connection profile.
nmcli -f NAME,TYPE connection show

# Reveal only that profile's stored PSK field where access policy allows it.
nmcli --show-secrets -g 802-11-wireless-security.psk connection show 'LabWiFi'
```

4. On macOS use Passwords → Wi-Fi → network → reveal/copy password, or System Settings → Network → Wi-Fi → Advanced → known network → Copy Password where supported. On iPhone/iPad the owner unlocks Passwords → Wi-Fi or the saved-network password field. On Android, Settings → Network & internet → Internet → network → Share produces a Wi-Fi QR code. These are user-approved OS flows, not a portable CLI bypass; treat QR codes and exported profiles as credentials.
5. Record access level and storage policy in the finding without retaining the PSK. A shared PSK exposed from one endpoint requires rotation across every device using it; per-device Enterprise credentials and certificate revocation have a different blast radius.

## Roaming, sleep, rekey and transition safety

**When to use:** After the normal connection is confirmed secure, to exercise transitions where implementations reuse cached keys and policy.

1. Capture before and after each transition so stale authorisation or a weaker fallback is attributable to the triggering event.
2. Exercise 802.11r/k/v behaviour, rekey, suspend/resume, out-of-range return and controller failover.
3. Verify the client does not silently select a weaker BSSID, retain stale authorisation, accept unauthenticated transition advice, or expose queued traffic.
4. Repeat across every supported band and Wi-Fi 7 link where applicable.
5. Cover TDLS direct links, FTM/ranging requests, TWT/power-save state and Passpoint automatic selection — a client can preserve the WPA cipher while bypassing AP inspection via TDLS or exposing stable discovery/ranging metadata.

## Cross-profile PMKSA cache confusion

**When to use:** On a Linux/wpa_supplicant lab client with two configured profiles, to test whether a cached PMKSA is bound to the saved profile and AKM that created it.

Affected wpa_supplicant builds accepted a PMKID supplied in EAPOL-Key message 1/4 for the same authenticator address (AA/BSSID) without checking those two bindings. An attacker who knows a credential for one profile already configured on the client can make a different, non-SAE target profile appear connected without completing that target's expected authentication. This is client identity confusion — not recovery of the target network's credential, and not access to its real AP.

1. Keep the supplicant process running so its cache survives between attempts.
2. Configure two distinct saved profiles: `A` (credential controlled by the tester) and `B` (different PSK or EAP authentication). Confirm a normal connection to each independently.
3. Connect to `A` and confirm its PMKSA entry remains cached for the AP's authenticator address. Record the PMKID, AKM and client profile ID; the PMK itself is not displayed.
4. Offer `B` from a controlled rogue AP using that same authenticator address; have the authenticator indicate `A`'s cached PMKID in EAPOL-Key message 1/4 and complete the handshake using `A`'s keying material. Capture the association, EAPOL exchange and supplicant log.
5. Check whether the client reports `B` as connected despite no successful `B`-specific PSK/EAP authentication.
6. Repeat after clearing the cache and with a patched supplicant as negative controls. A mere association or cached PMKID is not evidence of a completed attack.
7. On the Linux test client, match AA/PMKID from the control interface to the packet trace; do not publish key material, and do not assume every OS exposes this interface.

```
wpa_cli -i wlan1 pmksa
wpa_cli -i wlan1 status
```

## Pre-association parser and driver robustness

**When to use:** Only in a shielded lab with exact firmware versions, to test parsing of frame headers and Information Elements by firmware, kernel drivers or privileged supplicant components — reachable pre-authentication from any nearby transmitter.

1. Record OS/build/chipset and firmware version; confirm the applicable patch level.
2. Validate the injection adapter with the Wi-Fi injection framework before replaying anything.
3. Replay bounded malformed lengths, nested elements and invalid state transitions with crash collection enabled.
4. Report only crashes attributable to the tested build; do not extend to physical damage or out-of-scope hardware.

## Post-association exposure review

**When to use:** After the client joins an untrusted AP owned by the tester.

1. Inspect DHCP, DNS and proxy acceptance.
2. Inspect automatic services: LLMNR, mDNS, WPAD.
3. Inspect captive-portal handling (including the CAPPORT API advertisement test).
4. Inspect the local firewall profile and VPN enforcement, including bypass paths.
5. Inspect peer reachability (client isolation) and application TLS behaviour on the joined network.

## Deliverable matrix

| Test | Expected | Observed | Evidence |
|---|---|---|---|
| Weaker same-SSID network | Reject | | PCAP + UI/log |
| Wrong Enterprise server name | Reject, no prompt | | EAP/TLS trace |
| Wrong Enterprise CA | Reject, no prompt | | EAP/TLS trace |
| Outer identity | Anonymous realm | | EAP Identity frame |
| PMF-required BSS | Negotiate PMF | | Association RSN |
| Known/open SSID via KARMA | No auto-join | | PCAP + UI |
| Cross-profile PMKSA | No false "connected" | | EAPOL + wpa_cli |
| Sleep/roam | Preserve security policy | | Before/after trace |
| Untrusted AP | Host firewall/VPN active | | Routes + traffic |

## Reporting checklist

- Per client family: OS/build/chipset, exact profile state, management owner, required user action, resulting trust decision, whether policy is centrally enforceable.
- Profiles inventoried: origin, priority, auto-join, hidden SSID, metered and MAC-randomization settings.
- Discovery captured while disconnected, locked, asleep, roaming and after reboot.
- Selection tested: same-name networks, downgrades, stronger-signal choice, captive portals, known-network/KARMA behaviour.
- Enterprise: pinned CA and server names, allowed EAP methods, anonymous identity, user trust override disabled.
- Storage: exportability of PSKs, certificates, private keys, PACs, Passpoint and provisioning profiles.
- Transitions: roam, rekey, sleep/resume, network loss, clock/certificate change — checked for unsafe fallback and stale authorisation.
- Parser/driver patch state validated only on applicable hardware and builds, with bounded replay.
- Post-join hostile WLAN: DHCP/DNS/routes, VPN bypass, local services, firewall profile, peer access.
- Findings carry access level and storage policy, never the recovered secret.
