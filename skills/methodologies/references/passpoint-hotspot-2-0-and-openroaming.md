# Passpoint / Hotspot 2.0 / OpenRoaming Field Playbook

Operational procedures for assessing Passpoint (Hotspot 2.0), Online Sign-Up (OSU), and OpenRoaming deployments. Treat every stage separately: **discovery (ANQP/RCOI) selects a candidate → EAP authenticates client and server → the ANP applies network authorization.** A finding in one stage is not a compromise of another.

## Scope and ground rules

**When to use:** You are auditing enterprise Wi-Fi at an airport, hotel, campus, carrier hotspot, or conference venue, and you must determine how a Passpoint/OpenRoaming client selects, authenticates to, and is authorized by the local network.

Three separations to keep in your notes:

| Layer | Mechanism | Trust source | Attacker capability |
|---|---|---|---|
| Discovery | Beacon/probe IEs, GAS Public Action frames, ANQP | None — unauthenticated claims | Copy realm/RCOI/domain verbatim, serve fake ANQP |
| Authentication | 802.1X EAP (TTLS, TLS, AKA', AKA, PEAP/MSCHAPv2, SIM) | EAP server certificate + local CA/AAA name validation | Must defeat cert validation or reach a real AAA path |
| Authorization | RADIUS decision + ANP VLAN/ACL/accounting | Federation agreement, ANP policy | Depends on the AAA path, not the radio |

Preconditions for every technique below:

- **Radio capture:** adapter with monitor mode + injection support (`iw dev wlan0 set monitor otherbss`), 2.4 GHz and 5 GHz (many Passpoint deployments are 2.4 GHz-only for IoT; 6 GHz APs require a 6E-capable adapter).
- **Client-side observation:** a real device with the actual Passpoint profile (Android `settings` WLAN, iOS, Windows `netsh wlan show profiles`), or `wpa_supplicant` on Linux.
- **Lab AP:** `hostapd` ≥ 2.9 with WPA2/WPA3-Enterprise + `anqp_elem`/`apq` support compiled in.
- **RADIUS/AAA access:** read access to config or the ability to run a local RADIUS server (`freeradius`) — federation peers will not talk to you otherwise.
- **Federation path:** knowledge of, or the ability to observe, the ANP→IDP AAA route (direct, broker, or dynamic peer discovery).

## Enumerate Passpoint-capable access points

**When to use:** First reconnaissance step — you need the list of candidate APs and their advertised elements before touching anything else.

1. Put the interface in monitor mode and capture beacons and probe responses.

```bash
iw dev wlan0 set monitor otherbss
ip link set wlan0 up
tshark -i wlan0 -a duration:300 -w passpoint-beacons.pcapng
```

2. Filter for management frames carrying Interworking (element ID 107) and Hotspot 2.0 Indication (element ID 221).

```bash
tshark -r passpoint-beacons.pcapng -Y 'wlan.tag.number == 107 || wlan.tag.number == 221' \
  -T fields -e wlan.ssid -e wlan.bssid -e wlan.tag.number -e wlan.tag.length
```

3. Enumerate RCOIs advertised in the Interworking element and Hotspot 2.0 element (Realm/ANI, venue, provider). Decode with tshark's built-in dissector or the `anqp` field set:

```bash
tshark -r passpoint-beacons.pcapng -Y 'wlan.tag.number == 221' \
  -T fields -e wlan.mgt.venue.name -e wlan.mgt.roaming.consortium.oui
```

4. Record per AP: SSID, BSSID, band, advertised Interworking/H2O capability, and any RCOI OIs. Beacon advertisement is a *claim* only — treat all of it as attacker-controllable.

## Query ANQP over GAS before association

**When to use:** You need the full provider picture (realm, domain, EAP methods, RCOIs, PLMNs, OSU availability) — the beacon only carries a summary.

1. GAS rides 802.11 Public Action frames (management subtype 4), sent pre-association and pre-IP.

```bash
tshark -r passpoint-beacons.pcapng -Y 'wlan.fc.type_subtype == 4' \
  -T fields -e wlan.fixed.category_code -e wlan_mgt.gas.initial_request.dialog_token
```

2. Capture the response elements: ANQP Query List / Query Response (element 256/257), NAI Realm list (258), EAP Methods (271), Venue Name (264), Roaming Consortium OIs (261), PLMN list (280), OSU Providers (285), Online Sign-Up availability.

```bash
tshark -r passpoint-beacons.pcapng -Y 'wlan.tag.number == 256 || wlan.tag.number == 258 || wlan.tag.number == 271 || wlan.tag.number == 261' \
  -V
```

3. Trigger the query yourself from a client that supports it, or replay it. `wpa_supplicant` in debug mode logs the ANQP exchange it performs:

```bash
wpa_supplicant -dd -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf
```

4. Handle the comeback case: a large response returns a "comeback later" token; the client must re-query after the indicated delay or the response is dropped. Interference here is a denial-of-service on onboarding, worth noting.

5. Output to check off per AP: NAI realm(s), EAP method(s) + inner method, RCOI list, PLMN list (MCC/MNC), venue type, OSU provider name and URL.

## Stand up a Passpoint lab AP with local EAP

**When to use:** You need to reproduce client selection and EAP behavior, or test how a client validates your AAA server (name mismatch, missing CA, weak chain) — without touching production.

Preconditions: `hostapd` with WPA2-Enterprise/EAP support, FreeRADIUS with an EAP module, and a valid CA/leaf certificate pair.

1. Generate a private CA and a server certificate for the AP/AAA name you will advertise.

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=Lab Test CA"
openssl req -newkey rsa:2048 -nodes -keyout radius.key -out radius.csr -subj "/CN=radius.lab.local"
openssl x509 -req -in radius.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out radius.crt -days 365 -extfile radius.ext
```

2. Write the AP-side ANQP data file consumed by `hostapd`'s `apq=` directive. Format: `realm/<name>` line, then `eap=<method>`.

```bash
mkdir -p /etc/hostapd
cat > /etc/hostapd/anqp <<'EOF'
*/example.com
eap=TTLS
EOF
```

3. Write the AP configuration with the elements and RCOI list you want to advertise.

```bash
cat > /etc/hostapd/hostapd.conf <<'EOF'
interface=wlan0
driver=nl80211
ssid=Lab-Hotspot
hw_mode=g
channel=6
ieee80211n=1
wpa=2
wpa_key_mgmt=WPA-EAP
wpa_pairwise=CCMP
rsn_pairwise=CCMP
eap_server=1
eap_user_file=/etc/hostapd/hostapd.eap_user
ca_cert=/etc/hostapd/ca.crt
private_key=/etc/hostapd/radius.key
certificate=/etc/hostapd/radius.crt
auth_server_addr=127.0.0.1
auth_server_port=1812
auth_algs=1
anqp_elem=100,150,151,152,153,154,155,256,260,261,264,268435904,268435905
apq=/etc/hostapd/anqp
ap_list=001bc50460
EOF
```

4. Add the EAP user, validate the config, and start the AP.

```bash
echo '"labuser" MSCHAPv2 "labpass"' > /etc/hostapd/hostapd.eap_user
hostapd -t /etc/hostapd/hostapd.conf
hostapd /etc/hostapd/hostapd.conf -dd
```

5. Configure the client with a Passpoint profile: same CA, EAP method, and the AAA server name to be validated. On `wpa_supplicant`:

```bash
cat > /etc/wpa_supplicant/wpa_supplicant.conf <<'EOF'
network={
    ssid="Lab-Hotspot"
    key_mgmt=WPA-EAP
    eap=TTLS
    identity="labuser@example.com"
    phase1="ca_cert=/etc/hostapd/ca.crt"
    phase2="server_name=radius.lab.local"
}
EOF
```

6. Observe the four events separately: (a) ANQP request/response, (b) profile match decision, (c) EAP method selection and server-cert validation, (d) RADIUS accept/reject and VLAN/ACL assignment.

## Test EAP server-certificate validation (name and chain)

**When to use:** You have identified the trusted CA and expected AAA server names in the client's profile. This is where the pre-authentication claims become an authenticated fact — and where the real boundary of a rogue AP lies.

1. Extract the CA and the expected AAA server names from the installed profile, not from ANQP. On Android, pull the profile from the OS store; on a lab client, read the config you provisioned.
2. Serve a certificate whose SAN does not include the expected name and confirm the client refuses. Check the failure mode — some clients silently fall back to another candidate BSS rather than surfacing an error.
3. Serve a certificate signed by an unrelated CA and confirm rejection.
4. Serve a valid certificate but with an expired leaf, and separately with a name that matches only by wildcard, and observe acceptance.
5. Enumerate whether the client performs any name validation at all (some enterprise stacks accept any chain under the pinned CA).
6. Verify the TLS parameters in use on the RADIUS path.

```bash
openssl s_client -connect radius.lab.local:1812 -CAfile ca.crt -servername radius.lab.local -tls1_2 </dev/null
```

7. Any deviation here — missing `server_name`, missing pin, acceptance of an unrelated chain — is the finding that turns a copied RCOI into a credential-capture path. Document it as such.

## Assess OpenRoaming federation paths

**When to use:** The AP advertises an OpenRoaming RCOI (e.g. `001bc50460`) and you must determine where the EAP exchange is routed and how the two organizations authenticate each other.

Preconditions: RCOI recognized, plus visibility into the ANP's AAA configuration or the ability to observe RADIUS traffic between peers.

1. Identify the participants: the ANP operating the AP, the IDP that issued the subscriber credential, and any broker/roaming hub in the path.
2. Confirm the realm-to-IDP mapping and whether the ANP proxies to a broker or uses dynamic peer discovery.
3. Confirm inter-organization traffic is RadSec (RADIUS over TLS). Plain RADIUS between institutions is a finding.

```bash
openssl s_client -connect radius.peer.example.net:1812 -CAfile federation-ca.crt </dev/null
```

4. Verify the federation PKI: certificate issuer, expiry, and that the peer validates the client certificate presented by the other side.
5. Check for dynamic peer discovery (DNS SRV-based peer lookup, ANQP/peer advertisement). If peers are discovered automatically, verify that discovery cannot be spoofed to redirect AAA traffic.
6. Check for credential replay across the federation: the same SIM/username should be rejected by an IDP that never issued it.
7. Note that inter-organization trust never validates the radio advertisement — the ANP still owns the AAA decision and the resulting authorization policy.

## Audit Online Sign-Up (OSU) enrollment

**When to use:** The AP advertises OSU availability in ANQP and you must assess the enrollment flow. Note the precondition: **OSU was deprecated by the Wi-Fi Alliance on June 30, 2023**; only legacy Passpoint R2 deployments and older clients still expose it. Do not treat its absence as a defect, and do not treat its presence as current practice.

1. Enumerate the advertised OSU providers, names, icons, and server URLs from ANQP (element 285 and the OSU provider list).
2. Confirm whether the client validates the OSU server's HTTPS certificate and whether the received profile is validated before installation (CA, AAA server names, EAP method).
3. Check for a fallback enrollment path — a captive portal that issues a certificate or profile over an unauthenticated channel.
4. Observe where the temporary enrollment credentials are stored, their lifetime, and whether revocation is honored.
5. Confirm the flow does not install a profile trusting an attacker-controlled AAA server: capture the OSU server certificate during enrollment and compare it against the provider list the client was shown.
6. Modern alternative to check instead: MDM/carrier/app provisioning or the provider's HTTPS profile-download flow. Assess those endpoints for the same properties (certificate validation, profile integrity, revocation).

## Assess rogue-AP / evil-twin exposure of Passpoint claims

**When to use:** You want to determine whether a client that trusts ANQP/RCOI can be steered to an attacker-controlled AP, and how far that gets the attacker.

1. Build a candidate rogue AP advertising the target realm and RCOI. Use `hostapd` with `apq=` for the realm and `ap_list=` for the RCOI OI, mirroring the legitimate AP's advertisement.
2. Clone the full ANQP response (realm list, EAP methods, RCOIs, PLMNs, venue) so the selection stage produces identical results.
3. Present your own server certificate for the AAA name. Result determines the finding:
   - Client rejects on name/CA mismatch → only the selection stage is spoofable; document as discovery spoofing, no credential risk.
   - Client accepts → the client is trusting an unauthenticated certificate; report as high severity (credential interception, e.g. MSCHAPv2 challenge-response capture or TLS MITM).
4. Capture what the client sends before failure: EAP start, identity, method negotiation.

```bash
tshark -i wlan0 -Y 'eapol || wlan.fc.type_subtype == 4' -V
```

5. Repeat with a rogue AP that instead proxies EAP to the *legitimate* RADIUS server. If the client's EAP succeeds, the attacker gains association and Internet access, not credentials — report as an authorization/rogue-access issue rather than a credential leak.
6. Record the exact trust decision that failed or succeeded: CA pin, AAA server name match, or none.

## Extract and review installed Passpoint profiles

**When to use:** The client is already enrolled, and you need the trusted CA, AAA server names, EAP method, and credential type to model the trust boundary — or to assess profile protection on the device.

1. List stored Passpoint/OpenRoaming profiles.

```bash
netsh wlan show profiles
```

2. On Linux with `wpa_supplicant`, inspect the provisioned network blocks (note that credentials may be stored obfuscated or as a private key/certificate).

```bash
grep -A 20 'network=' /etc/wpa_supplicant/wpa_supplicant.conf
```

3. On Android, export the profile via MDM or device-owner tooling; on iOS, the profile is generally not user-exportable — note that as a limitation and test via MDM deployment instead.
4. Record: home provider domain, realm, EAP method and inner method, CA(s), expected AAA server names, accepted RCOIs/PLMNs, credential type (password, cert/key, SIM), and update/renewal policy.
5. Assess at-rest protection of the credential material on the device (file permissions, keystore usage, backup inclusion).

## Enumerate a NAI realm and EAP method matrix

**When to use:** You need a defensible inventory of every realm and EAP method the site accepts, to identify weak inner methods or realms routed to shared infrastructure.

| Artifact | Source | What it tells you |
|---|---|---|
| NAI realms | ANQP 258, AP config | Where AAA is routed; identical realm across venues = shared backend |
| EAP methods | ANQP 271 | TLS vs PEAP vs AKA vs SIM; flag non-TLS inner methods |
| RCOIs | ANQP 261, `ap_list` | Which federated providers are trusted |
| PLMNs | ANQP 280 | Cellular credential support (MCC/MNC) |
| OSU providers | ANQP 285 | Onboarding surface |
| NAI realm → EAP | `apq=` file / RADIUS realm config | Exact credential flow per realm |

1. Collect ANQP answers for every BSS (see the GAS section) and normalize into a table.
2. Correlate each realm with the RADIUS route actually in use, where visible.

```bash
grep -R -n 'realm\|auth_order\|virtual_server\|proxy' /etc/freeradius/3.0/mods-enabled/
```

3. Flag: PEAP/MSCHAPv2 without server-cert validation as the EAP identity protection; SIM/AKA' as strong; certificate-based without pinning as dependent on CA trust alone.

## Test AAA authorization outcomes

**When to use:** EAP succeeds but you need to know what access the credential actually buys — this is the third and final layer.

1. Authenticate with a valid credential and capture the RADIUS attribute set (VLAN, ACL, filter, session timeout, accounting).
2. Attempt the same with a subscriber account that should be limited (guest tier, native-only roaming) and compare the returned policy.
3. Attempt authentication with an identity whose realm belongs to a *different* IDP and confirm the ANP does not silently route it locally.
4. Check whether the ANP applies its own policy (bandwidth caps, walled garden, device-count limits) independent of the IDP's decision, and whether the IDP can override it.
5. Verify accounting records are written and that the RADIUS shared secret between ANP and IDP/broker is not a default value in the deployment.

## Capture and preserve evidence

**When to use:** Every finding above needs reproducible packets and configs; beacons and ANQP are volatile and easily missed.

1. Capture per-AP frames with the BSSID as a capture filter.

```bash
tshark -i wlan0 -f "wlan.bssid == 00:11:22:33:44:55" -w evidence-bssid.pcapng
```

2. Extract a redacted, human-readable ANQP summary per AP.

```bash
tshark -r evidence-bssid.pcapng -T fields \
  -e wlan.ssid -e wlan.bssid -e wlan_mgt.na_i_realm.domain \
  -e wlan_mgt.eap_method -e wlan_mgt.roaming.consortium.oui | sort -u
```

3. Record device and OSU client-side logs (`wpa_supplicant -dd`, Android `logcat | grep -i hs20`, `ioreg` on iOS) alongside the radio capture.
4. Save the client profile (redacted) and the exact CA fingerprints used for validation.

```bash
openssl x509 -in ca.crt -noout -fingerprint -sha256
```

5. Log timestamps in UTC; ANQP and OSU changes are version-gated (OSU deprecation 2023-06-30; Passpoint R3/R4 feature differences) and clients behave differently across releases.

## Report checklist

| # | Check | Evidence | Severity driver |
|---|---|---|---|
| 1 | ANQP/RCOI spoofed on a rogue AP | pcap of rogue ANQP + client behavior | Discovery only, or client acceptance |
| 2 | EAP server cert not validated by client | client logs + rogue cert | Credential interception |
| 3 | Weak inner EAP method (PEAP/MSCHAPv2) | ANQP 271 + RADIUS exchange | Offline cracking of captured challenge-response |
| 4 | Plain RADIUS between federation peers | port 1812 visible on the wire | Credential relay in clear |
| 5 | Federation peer certificate not verified | RadSec handshake | Peer spoofing / AAA redirection |
| 6 | Dynamic peer discovery spoofable | DNS SRV / peer advertisement test | AAA traffic redirection |
| 7 | OSU enrollment installs profile without validation | OSU server cert + installed profile | Persistent trust in attacker AAA |
| 8 | Profile credentials stored weakly on device | File/keystore inspection | Credential theft from device |
| 9 | Authorization not enforced (guest gets full access) | RADIUS attributes, traffic tests | Policy bypass |
| 10 | Vendor default RADIUS secret | Config review | AAA spoofing |
| 11 | Subscription/profile renewals unverified | Update flow observation | Long-lived rogue trust |
| 12 | OSU still advertised post-2023-06-30 | ANQP 285 | Legacy exposure, informational |

## Common misconfigurations and their symptoms

| Symptom | Likely cause | Verify |
|---|---|---|
| Client associates but never authenticates | Realm routes to an IDP that never replies; missing peer route | RADIUS log on ANP; broker routing table |
| Client ignores all Passpoint networks | Profile's RCOI/domain does not match ANQP; expired client profile | Compare ANQP realm/RCOI to profile |
| Client picks a hotspot the operator never enabled | Any AP copying an RCOI becomes a candidate | Rogue AP test above |
| OSU advertised but enrollment fails | Deprecated feature, retired provider, expired HTTPS cert | OSU server TLS handshake; provider list |
| AP advertises H2O but no ANQP response | `anqp_elem`/`apq` misconfigured, AP does not answer Public Action frames | tshark on subtype-4 frames |
| Federation peer rejects valid subscriber | Realm/DN mismatch between ANP and IDP | RADIUS Attribute-Type 77 (realm) on the wire |
