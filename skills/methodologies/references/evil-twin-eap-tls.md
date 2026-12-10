# Enterprise EAP Evil Twin Field Playbook (incl. EAP-TLS)

## Scope and Preconditions

| Requirement | Detail |
|---|---|
| Radio | 5 GHz-capable adapter in monitor + AP (managed) mode; known target SSID and channel |
| Isolation | Test client on the rogue AP must be an authorized, isolated test account; rogue AP does not need the real RADIUS server |
| Airtime/capture | `airodump-ng`, `tshark` with EAP reassembly enabled |
| Rogue tooling | EAPHammer (`./eaphammer --cert-wizard` interactive) or hostapd-mana |
| Certificates | Short-lived, self-signed lab CA + server cert for the rogue AP; client profile under test decides whether it is trusted |
| Scope limits | One client/profile per run; restore `hostapd.ini` settings after the run |
| Method | Testing is passive-verification plus one active rogue association; no real credential use against production RADIUS |

Rogue AP flow: advertise expected SSID + 802.1X AKM, then terminate EAPOL locally or forward to your own EAP server. The client picks the BSSID, runs EAPOL, and decides whether to trust the presented authentication server. The beacon does **not** advertise PEAP/TTLS/EAP-TLS — EAP-Request proposes a method and the client may Nak or reject it. Offering a weaker method is not a downgrade if the client profile forbids it.

TLS-based methods hinge on server-certificate validation: if the client accepts a rogue certificate, the tunnel terminates on your endpoint and you read the inner exchange. A passive sniffer of the legitimate link does not.

---

## Technique: RSN Cipher Suite Pre-Flight (Association Gate)

**When to use:** Before any EAP testing, to rule out a client that cannot associate with your rogue BSSID. An association failure is *not* evidence about certificate validation.

1. Compare legitimate vs rogue beacon selectors: RSN group cipher, pairwise ciphers, AKM, PMF.
2. For the `00:0f:ac` RSN cipher OUI: selector type `2` = TKIP, type `4` = CCMP. Confirm the OUI in Wireshark when another vendor suite is advertised.
3. In hostapd, restricting `wpa_pairwise=CCMP` only also sets the group cipher to CCMP. EAPHammer reads this from `settings/core/hostapd.ini`, whose default may be `TKIP CCMP`; set it to `CCMP` for a CCMP-only target and restore the prior value afterwards.
4. A rogue offering CCMP as a pairwise choice while advertising TKIP as group cipher can still be rejected by a CCMP-only client before any EAP exchange.

```bash
# Compare RSN cipher selectors in the legitimate and rogue beacon frames.
tshark -r enterprise.pcapng -Y 'wlan.fc.type_subtype == 0x08' -T fields \
-e wlan.bssid -e wlan.rsn.gcs.type -e wlan.rsn.pcs.type \
-e wlan.rsn.akms.type -e wlan.rsn.capabilities.mfpr | sort -u
```

---

## Technique: Reconstruct the Legitimate Enterprise Profile

**When to use:** To learn the outer identity format/realm, the EAP methods the client actually answers, TLS version, and the real authentication-server certificate. SSID plus "AUTH MGT: WPA-Enterprise" is not enough to configure a convincing rogue.

1. Copy radio/security parameters from the baseline profile-building workflow (SSID, cipher suite, AKM).
2. Capture one normal authentication on the target BSSID's fixed channel (roam/reconnect if the client is already associated).
3. List outer identities, EAP request/response types, and method numbers in time order.
4. Confirm EAP type numbers against the IANA registry; common values:

| EAP type | Method |
|---|---|
| 1 | Identity |
| 13 | EAP-TLS |
| 21 | TTLS |
| 25 | PEAP |
| 43 | EAP-FAST |
| 50 | EAP-AKA' |
| 52 | EAP-pwd |
| 55 | TEAP |

```bash
# Save a complete authentication exchange on the target BSSID's fixed channel.
sudo airodump-ng --bssid "${AP_BSSID}" --channel "${CHANNEL}" \
--write enterprise-auth --output-format pcap wlan0mon

# List visible outer identities and requested/responded EAP types in time order.
tshark -r enterprise-auth-01.cap -Y eap -T fields -E separator=/t \
-e frame.time -e wlan.sa -e eap.code -e eap.type -e eap.identity

# Expand EAP Nak messages and the selected method to see what the client refused or proposed.
tshark -r enterprise-auth-01.cap -Y 'eap.type == 3 || eap.type > 3' -V
```

5. Interpret identities: `anonymous@example.org` still leaks the routing realm. A real username, host principal, IMSI-derived NAI, or stable device identity gives a more precise outer-identity format but never reveals the phase-two credential.
6. Do not assume PEAP because it is common — EAP type selection happens after association and cannot be read from the beacon.

---

## Technique: Extract the Legitimate RADIUS Identity (Certificate)

**When to use:** To compare naming/chain conventions, expiry cadence, and EKU of the real server cert against your lab cert. Also the way to learn the certificate the client is expected to trust.

**Preconditions:** The capture contains the full EAP-TLS/PEAP/TTLS handshake and EAP-TLS reassembly is enabled. **With TLS 1.3 the Certificate message is encrypted — passive extraction is intentionally unavailable.**

1. Export the first certificate of the first decoded `Certificate` message. Wireshark reassembles fragmented EAP-TLS before exposing `tls.handshake.certificate`.
2. Confirm in Wireshark that the frame came from the legitimate authentication-server side — a later EAP-TLS client certificate satisfies the same filter field.
3. Inspect subject/issuer/dates/EKU/SANs/fingerprint.

```bash
# Extract the first certificate from the first visible TLS Certificate message.
CERT_HEX="$(tshark -2 -r enterprise-auth-01.cap \
-Y 'tls.handshake.type == 11 && tls.handshake.certificate' \
-T fields -e tls.handshake.certificate | head -n 1 | cut -d, -f1)"
printf '%s' "${CERT_HEX}" | tr -d ': \r\n' | xxd -r -p > radius-server.der

# Print the names, issuer, validity, EKU, SANs and fingerprint used to identify the service.
openssl x509 -inform DER -in radius-server.der -noout \
-subject -issuer -dates -ext subjectAltName -ext extendedKeyUsage -fingerprint -sha256
```

4. Empty `CERT_HEX` → dissector did not reconstruct a certificate; re-check capture completeness or enable EAP-TLS reassembly.
5. If TLS 1.3 or no capture: use approved client/RADIUS logs, an exported managed profile, or the certificate presented during a controlled connection attempt.
6. Copying the public certificate or its subject text does **not** copy the private key and cannot pass validation. A silent rogue requires one real trust failure: no validation, user override/TOFU, a CA the profile accepts with insufficient name constraints, or possession of the real matching key.

---

## Technique: Inspect the Client Profile Inventory (Local, No Radio)

**When to use:** First, when you need to predict which phase-two methods can be reached at all. These values are never transmitted by the AP but decide every PoC below.

1. Read the client's managed/MDM Wi-Fi profile on the test endpoint.
2. Extract: trusted root hashes / CA files; `domain_match` / `domain_suffix_match` (or Windows `ServerNames`); permitted outer and inner EAP methods; anonymous identity; prompt / TOFU policy; whether machine and user credentials are chained.
3. Cross-check against the captured EAP method list from the previous technique — a mismatch means the capture was not the profile you think.

---

## Technique: PEAP / MSCHAPv2 Rogue Server

**When to use:** To test whether a client that trusts your rogue CA will hand over an MSCHAPv2 challenge-response for the outer identity.

**Preconditions:** EAPHammer built with cert support; a dedicated short-lived lab certificate; test client authorized for this SSID; `hostapd.ini` cipher setting matched to the target (see cipher pre-flight).

1. Generate a dedicated certificate in the interactive wizard and verify the active certificate before the run.
2. Offer PEAP with only MSCHAPv2.
3. Keep the tool's original output; verify any conversion format before performing a password audit.
4. Expected outcome if the client trusts the rogue: inner username + MSCHAPv2 challenge-response at your endpoint (not plaintext).

```bash
# Create a dedicated certificate for this isolated rogue-server validation test.
sudo ./eaphammer --cert-wizard

# Offer PEAP with only MSCHAPv2 to the owned test client.
sudo ./eaphammer -i wlan0 --channel 6 --auth wpa-eap --essid "Corp-Lab" --creds \
--negotiate manual --phase-1-methods PEAP --phase-2-methods MSCHAPV2
```

---

## Technique: TTLS / PAP Rogue Server

**When to use:** To test whether the profile permits a PAP inner method, which exposes a plaintext password inside your TLS endpoint.

1. Run as a separate run against the same test client.
2. If TTLS/PAP is accepted, the rogue server sees the password in its decrypted inner exchange — a passive PCAP of the legitimate WLAN does not.
3. A client pinned to TTLS/MSCHAPv2 will not switch to PAP merely because PAP was proposed.

```bash
# In a separate run, offer TTLS with only PAP to test whether the profile permits it.
sudo ./eaphammer -i wlan0 --channel 6 --auth wpa-eap --essid "Corp-Lab" --creds \
--negotiate manual --phase-1-methods TTLS --phase-2-methods TTLS-PAP
```

---

## Technique: EAP Method Negotiation and GTC Downgrade

**When to use:** To determine whether the client's inner-method policy allows a weaker method than intended, and whether the client accepts your rogue outer TLS server.

1. Remember the mechanics: the server sends an `EAP-Request` for a method; a client that cannot or will not use it replies `EAP-Nak` listing acceptable methods. Inside PEAP/TTLS there is a second, inner-method choice.
2. Reordering offers (e.g. GTC before MSCHAPv2) succeeds only if the profile permits that inner method **and** the client accepts the rogue outer TLS server.
3. A client pinned to MSCHAPv2/EAP-TLS, or one that rejects the server certificate, will not surrender plaintext just because GTC appeared first.
4. A Nak or aborted TLS exchange is the important observed outcome — not your configured method list.

EAPHammer negotiation modes:

| Mode | Behaviour |
|---|---|
| `balanced` | Offers GTC early, then falls back to other methods (documented default behaviour) |
| `weakest` | Exhaustively orders phase-2 methods weakest → strongest; slower |
| `gtc-downgrade` | Specifically offers PEAPv1/GTC |

```bash
# Offer the documented balanced inner-method sequence to one authorized test client.
sudo ./eaphammer -i wlan0 --channel 6 --auth wpa-eap --essid "Corp-Lab" --creds \
--negotiate balanced

# In a separate run, test whether that client accepts PEAPv1/GTC specifically.
sudo ./eaphammer -i wlan0 --channel 6 --auth wpa-eap --essid "Corp-Lab" --creds \
--negotiate gtc-downgrade

# In another run, offer the full weakest-to-strongest phase-2 sequence.
sudo ./eaphammer -i wlan0 --channel 6 --auth wpa-eap --essid "Corp-Lab" --creds \
--negotiate weakest
```

5. Retain the EAP-Request, EAP-Response/Nak, TLS certificate, and phase-two exchange for each run.
6. Do not label a username/password prompt or an MSCHAPv2 response as plaintext GTC disclosure.

---

## Technique: hostapd-mana TTLS/PAP Lab Alternative

**When to use:** When the EAP method and user database must be stated explicitly instead of being driven by EAPHammer's negotiation modes. Same trust boundary, same controlled rogue-server case.

**Preconditions:** `hostapd-mana` installed; a CA + server certificate/key for the rogue AP; a test EAP user database file.

1. Write the AP and EAP server configuration: WPA-EAP key management, `wpa_pairwise=CCMP` (also sets the group cipher), `eap_server=1`, `eap_server_base` pinned to TTLS/PAP, CA/server cert paths.
2. Write the user database file. Method tokens are case-sensitive; confirm the exact token accepted by your build's `eap_user_file` parser (TTLS PAP/CHAP/MSCHAPv2 variants) and the expected password encoding — PAP stores the password in the file in a directly usable form.
3. Start the AP, then associate the single test client and capture the exchange.

```bash
cat > /tmp/hostapd-mana.conf <<'EOF'
interface=wlan0
driver=nl80211
ssid=Corp-Lab
hw_mode=g
channel=6
ieee80211n=1
wpa=2
wpa_key_mgmt=WPA-EAP
wpa_pairwise=CCMP
rsn_pairwise=CCMP
eap_server=1
eap_server_base=method=ttls_pap
eap_user_file=/tmp/eap_users
ca_cert=/tmp/ca.pem
server_cert=/tmp/server.pem
private_key=/tmp/server.key
EOF

# username TAB password TAB method-token
printf 'testuser\tTestPass123\tTLS_PAP_AUTH\n' > /tmp/eap_users

sudo hostapd /tmp/hostapd-mana.conf
```

4. Verify the outcome in the client-side EAP logs and in the hostapd console: association success plus a completed inner exchange means your endpoint terminated the TLS session and saw the inner credentials.

---

## Technique: Credential Exposure Classification

**When to use:** After each run, to record what the rogue endpoint actually captured. Judge exposure at the inner message, not at the final EAP-Success status — a rogue can log a GTC password and then reject the session because it lacks an account database.

| Negotiated client behavior | Data available at the rogue EAP endpoint after the client accepts it |
|---|---|
| PEAP-MSCHAPv2 | Inner username and MSCHAPv2 challenge-response; not a plaintext password |
| PEAP/GTC | Password or token text inside the accepted tunnel |
| PEAP with inner EAP-TLS | Certificate authentication, not a password |
| TTLS/PAP or TEAP Basic-Password-Auth | Inner username and plaintext password inside the rogue TLS endpoint |
| TTLS/CHAP or TTLS/MSCHAPv2 | Inner username and challenge-response, not plaintext |
| EAP-FAST/GTC | Password or token text inside the accepted tunnel |
| EAP-TLS or inner EAP-TLS | Client certificate and proof of possession; never the private key or a reusable password |
| EAP-SIM/AKA/AKA' | Potential permanent or pseudonymous identity before authentication; no SIM secret |
| Correctly pinned TLS profile | No protected inner credential: client rejects the rogue certificate or method first |

---

## Technique: Result Classification

**When to use:** To close out a run without misattributing failures.

| Observation | Meaning |
|---|---|
| Client never associates; RSN selectors differ | Cipher-suite mismatch (pre-flight issue). No certificate conclusion possible |
| EAP-Nak for the offered method | Successful defense; method forbidden by profile. Not a failed guess |
| TLS alert / handshake abort before inner exchange | Server certificate rejected by the client. Successful defense |
| Client accepts rogue cert, then inner exchange completes | Trust failure confirmed — client-side validation gap, user override, or over-broad CA |
| Inner GTC with password/token text | Plaintext disclosure at the rogue endpoint; rotate the credential |
| Inner MSCHAPv2/CHAP response only | Offline-crackable challenge-response; treat as credential exposure and rotate |
| Inner EAP-TLS client certificate obtained | Certificate-based auth exposed; treat as a credential (revoke/rotate) |
| Prompt/TOFU accepted by the user | Override-driven exposure, not a silent validation bypass |
