# WPA-Enterprise / IEEE 802.1X Field Playbook

## Operating model

WPA-Enterprise replaces one network-wide PSK with 802.1X/EAP. Three components negotiate per-session keys:

- **Supplicant** (client)
- **Authenticator** (AP / WLC)
- **Authentication server** (RADIUS)

EAPOL frames carry EAP between client and AP only. The AP encapsulates EAP in RADIUS (Access-Request / Access-Challenge) to the server, which returns Access-Accept / Access-Reject plus optional authorization attributes. The server derives the MSK, ships key material to the AP via RADIUS; the AP takes the first 32 bytes as the PMK, then both sides run the standard four-way handshake.

Three trust decisions must each be tested independently:

1. Does the client authenticate the EAP server (server-cert validation)?
2. Does the RADIUS server trust this AP/controller as a valid client (shared secret)?
3. Do authorization attributes place the authenticated identity in the intended role/VLAN?

Failure of any one is a finding even when AES-CCMP/GCMP remains cryptographically sound.

## Inventory the target

**When to use:** Before any credential or attack testing. Determines which endpoint is authenticated, how the PMK is scoped, and what access is granted.

Actions:

1. Identify SSID, BSSID, band, RSN AKM, PMF capability, and VLAN assignment for every BSSID.
2. Record outer and inner EAP methods separately (e.g. PEAP outer / MSCHAPv2 inner).
3. Note anonymous identity and realm behavior advertised in EAP-Identity.
4. Record server certificate subject name, issuer, expiry, and trust anchor.
5. Classify credential type: password, client certificate, SIM/soft-token, or device-bound secret.
6. Identify RADIUS transport (UDP/1812/1813, whether protected by TLS/IPsec) and the shared-secret boundary between AP and server.
7. Record pairwise and group ciphers, AKM, and PMF policy per BSSID.

Example capture and parse:

```bash
sudo airodump-ng -K wpa
sudo aircrack-ng --interactive wpa.cap
```

```bash
# RSN IE / AKM identification
sudo wpa_cli -i wlan0 scan_results
```

## WPA2-Enterprise, WPA3-Enterprise, and 192-bit mode

**When to use:** When a network is labelled "Enterprise" but you must know the actual radio profile, or when assessing a 192-bit deployment.

Actions:

1. Treat "Enterprise" as a statement about the 802.1X path only — it says nothing about radio cipher or EAP method.
2. Expect WPA2-Enterprise BSSIDs to advertise an 802.1X AKM with CCMP-128 data ciphers.
3. Expect WPA3-Enterprise to keep the same supplicant/authenticator/RADIUS architecture while requiring PMF.
4. Identify the Suite B-192 profile by the 802.1X Suite B-192 AKM `00-0F-AC:12` in the RSN information element. Deployed 192-bit profiles normally pair it with GCMP-256 for data and BIP-GMAC-256 for protected group frames.
5. In hostapd / wpa_supplicant, the corresponding key-management mode is `WPA-EAP-SUITE-B-192`.

```conf
# hostapd 192-bit style profile (illustrative)
wpa_key_mgmt=WPA-EAP-SUITE-B-192
rsn_pairwise=GCMP-256
ieee80211w=2
```

6. Test each client separately against mixed WPA2/WPA3 and 128/192-bit deployments — an unsupported 192-bit profile often makes a device silently roam to a different BSSID rather than fail.

## Server-certificate validation (EAP-TLS/PEAP/TTLS)

**When to use:** Primary test for whether a client actually authenticates the EAP server before releasing credentials. The highest-value check on most enterprise networks.

Actions:

1. Confirm whether the client pins the RADIUS/EAP server certificate, by CA subject, by exact name, or not at all.
2. Attempt a rogue EAP server with an attacker-controlled CA.
3. Observe whether the client:
   - aborts with an unknown-CA / certificate-validation failure,
   - accepts the certificate and completes the tunnel,
   - accepts only on a specific name mismatch path.

```bash
# Bring up a rogue AP presenting an attacker CA
sudo ./hostapd-wpe -h
sudo cat hostapd.conf
```

```conf
# minimal attacker EAP server (eapd/eap_server side)
eap_server=1
eap_server_certificate=/path/rogue.crt
eap_server_private_key=/path/rogue.key
eap_server_ca_cert=/path/rogue-ca.crt
```

4. On the client, capture the failure reason rather than guessing:

```bash
sudo wpa_cli -i wlan0 status
sudo wpa_cli -i wlan0 reauth
```

5. Repeat with hostname mismatch (cert issued for a different CN) and with an expired cert, plus a cert whose issuer is a public CA but the name is wrong. Validation strictness differs across these cases.
6. Record per client type: supplicant, MDM-managed profile, vendor-specific profile.

## Certificate-authenticated EAP (EAP-TLS)

**When to use:** When the network uses client certificates as the credential; the password attack surface is absent and certificate validation becomes the whole test.

Actions:

1. Enumerate whether client certs are validated on:
   - issuer/CA only,
   - issuer plus subject/identity,
   - subject plus extended key usage,
   - with or without certificate revocation (CRL/OCSP).
2. Attempt enrollment with a self-signed or rogue-CA-issued client certificate.
3. Attempt enrollment with a valid CA-issued cert for the wrong identity — this separates authentication from authorization.
4. Check CRL/OCSP enforcement by presenting a revoked certificate.

## Inner-EAP method weakness (MSCHAPv2, PAP, GTC, LEAP)

**When to use:** When the outer method is a tunnel (PEAP/TTLS) and the inner method is password-based — the classic reusable-verifier leak.

Actions:

1. Identify the inner method. A PEAP-MSCHAPv2 or LEAP deployment exposes a challenge-response that can be cracked offline.
2. Capture the challenge-response exchange.

```bash
# capture EAPOL + authentication frames
sudo airodump-ng -J -c 1 -w eap_handshake wlan0mon
```

3. Note that LEAP exposes the inner password in near-cleartext-equivalent form within the tunnel; PEAP-MSCHAPv2 exposes a hash for offline cracking; TTLS-PAP exposes the password in the tunnel; PAP/GTPC transmit it with no protection at all.
4. Test PAP/GTPC (cleartext inner) capture for direct credential recovery without any cracking.
5. Prefer inner methods with no reusable verifier (TLS, TTLS with certs) as remediation, plus server-cert pinning.

## EAP relay / nested-tunneling

**When to use:** When the authenticator transparently forwards an inner EAP method into an outer tunnel it should terminate (EAP chaining). Removes the client's ability to validate the true server.

Actions:

1. Determine the terminator: does the AP or the RADIUS server terminate the outer tunnel?
2. Attempt to nest an inner tunnel inside the outer tunnel so the client validates a server the AP never checks.
3. Check whether the client rejects a relayed EAP identity mismatch, or whether it silently accepts.
4. Treat "outer server cert valid but inner target unauthenticated" as a finding.

## Rogue AP and evil-twin assessment

**When to use:** To test whether clients will associate with an attacker BSS advertising the same SSID, and whether the 802.1X handshake prevents credential release.

Actions:

1. Broadcast a same-SSID BSS on the target channel/band with the target's AKM and cipher.
2. Observe client behavior:
   - client refuses to associate to an unknown BSSID (BSSID pinning),
   - client associates and starts EAP but never sends credentials when the server is invalid,
   - client sends full EAP response — credential exposure.

```bash
# rogue AP with hostapd
sudo hostapd /tmp/rogue-ap.conf
```

```conf
interface=wlan0
ssid=TargetSSID
hw_mode=g
channel=6
auth_server_addr=10.0.0.1
auth_server_port=1812
auth_server_shared_secret=secret
ieee8021x=1
eap_server=1
eap_user=admin
eap_pass=admin
eap_ap_stateful=1
```

3. Record BSSID-pinning behavior per client and whether SSID-only matching applies.

## RADIUS trust boundary

**When to use:** When you control or can reach the segment between the AP and the RADIUS server, or when testing the server's client-validation policy.

Actions:

1. Test whether the RADIUS server validates the shared secret on every request — a request with a wrong secret must be dropped silently, not answered.
2. Test whether the server validates the source IP / NAS-IP-Address / NAS-Identifier attributes.
3. Test whether a rogue authenticator can proxy EAP transparently: send a valid Access-Request with a correct shared secret and an altered NAS-Port-Id or NAS-IP-Address to attempt VLAN/policy bypass.
4. Test whether an attacker who learns the shared secret can impersonate the AP and issue its own Access-Accept.

```bash
# RADIUS probing with a wrong shared secret
radtest 10.0.0.1 admin 'wrong-secret'
```

```bash
# service / attribute inspection
sudo tcpdump -ni any -s0 -w radius.pcap 'udp port 1812 or udp port 1813'
```

5. Check RADIUS transport protection: if UDP/1812 is used without TLS/IPsec, MSCHAPv2 responses and key material traverse the clear; use radsec/TLS or IPsec as remediation.

## Authorization: role, VLAN, and ACL enforcement

**When to use:** After authentication succeeds. Access-Accept may still grant the wrong network position.

Actions:

1. Authenticate with a valid low-privilege identity and inspect the returned attributes.
2. Test whether the identity's VLAN/ACL assignment comes from:
   - the RADIUS server's attribute,
   - the authenticator's local config (ignoring RADIUS),
   - a static/untagged fallback.

```bash
sudo tcpdump -ni any -s0 -w accept.pcap 'udp port 1812'
sudo freeradius-client -h 10.0.0.1 -u admin -p 'password' 10.0.0.50
```

3. Test attribute tampering by replaying an Access-Accept with a modified VLAN/Role attribute toward the authenticator.
4. Test whether the authenticator honors RADIUS attributes at all, or always applies a local policy.
5. Test re-authentication (CoA / reauth) and session-timeout behavior for downgrade to a lower-privileged VLAN.
6. Confirm that a VLAN with no authorization attribute does not become a default broad-access segment.

## Downgrade and transition attacks

**When to use:** On mixed WPA2/WPA3 deployments, or where PMF can be disabled.

Actions:

1. Attempt to force PMF to `optional`/`0` by crafting a beacon or association with a modified RSN IE.
2. Attempt to steer a WPA3-capable client to a WPA2-only BSSID of the same SSID (as above, evil twin).
3. Attempt to strip the 192-bit AKM (`00-0F-AC:12`) from the RSN IE so the client falls back to a 128-bit suite.
4. Attempt EAP-method downgrade: offer only weak inner methods (GTC/PAP/MSCHAPv2) and observe whether the client accepts.
5. Test whether the client validates the negotiated AKM/cipher as expected against the network's intended policy.

## Build a local WPA-Enterprise lab

**When to use:** To establish a known-good baseline and to practice Enterprise/EAP attack workflows without touching production.

Actions:

1. Install a local CA, issue a server certificate, and generate client certs.
2. Run an EAP server and hostapd as the authenticator.
3. Configure the client with the CA pin and correct identity.

```bash
# local CA + server certificate
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout ca.key -out ca.crt -subj "/CN=Lab Root CA"

sudo openssl req -newkey rsa:2048 -nodes \
  -keyout server.key -out server.csr -subj "/CN=lab-radius.lab"

sudo openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key \
  -CAcreateserial -out server.crt -days 825
```

4. Hostapd EAP server for a local lab (PEAP/MSCHAPv2):

```conf
interface=wlan0
ssid=LabEnterprise
hw_mode=g
channel=1
ieee8021x=1
eap_server=1
eap_user=labuser
eap_pass=labpass
eap_server_certificate=server.crt
eap_server_private_key=server.key
eap_server_ca_cert=ca.crt
use_pae_group_addr=1
```

5. Client configuration with CA pin (correct baseline for comparison against production):

```conf
network={
    ssid="LabEnterprise"
    eap=PEAP
    identity="labuser@example.lab"
    password="labpass"
    ca_cert="/path/ca.crt"
    phase2="MSCHAPV2"
    eap_pae_group_addr=1
}
```

```bash
sudo wpa_supplicant -D wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf
```

6. Confirm the four-way handshake and key derivation succeed, then verify what the client sends when the server certificate is replaced by a rogue CA — the difference between lab and production is the finding.

## Capture and tooling reference

**When to use:** Throughout, for evidence collection.

| Purpose | Command |
|---|---|
| Target listing | `sudo airodump-ng wlan0mon` |
| EAPOL/handshake capture | `sudo airodump-ng -J -c 1 -w eap_handshake wlan0mon` |
| Packet inspection | `sudo wireshark -r eap_handshake.pcap -Y 'eapol || radius' -V` |
| RADIUS capture | `sudo tcpdump -ni any -s0 -w radius.pcap 'udp port 1812 or udp port 1813'` |
| RADIUS attribute view | `sudo freeradius-client -h 10.0.0.1 -u user -p pass 10.0.0.50` |
| Client status / reauth | `sudo wpa_cli -i wlan0 status` / `sudo wpa_cli -i wlan0 reauth` |
| Rogue EAP server | `sudo hostapd /tmp/rogue-ap.conf` |
| AP-side hostapd | `sudo hostapd /etc/hostapd/hostapd.conf` |

## Preconditions and scope notes

- AP-client association tests need a supported adapter in monitor mode plus AP mode; confirm the adapter driver supports both before scheduling.
- Rogue-AP tests need the target SSID, channel, and AKM known; obtain these during inventory.
- Certificate tests need client-side access to the supplicant configuration (or an MDM-controlled profile, which may not be modifiable — document it as a control rather than a failure).
- RADIUS boundary tests require either network placement on the AP↔RADIUS segment or a known shared secret. Without the segment, limit testing to the client-side trust decisions.
- Any test that captures credentials must be scoped to accounts you own or have written authorization to test.
