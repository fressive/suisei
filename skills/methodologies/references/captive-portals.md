# Captive Portals — Field Playbook

## Scope and Preconditions

| Item | Requirement |
|---|---|
| Target | Guest WLAN with an onboarding/payment/policy portal |
| Radio access | A compatible adapter in monitor mode (for wireless-side testing) |
| L2 position | On the same broadcast domain or a routed hop from the portal gateway |
| OS tools | `iw`, `ip`, `iwconfig`, `curl`, `dig`, `tcpdump`, `tshark`, `nmap` |
| Optional | `aircrack-ng`, `scapy`, `python3` with `impacket`/`httpx` |
| Test window | Portal operator aware; do not brute force or hold sessions without agreement |
| Never do | Modify carrier state for paying customers, persist beyond test window, or stress the payment path |

Key concept to keep in mind while executing: the portal is an **authorization layer**, not encryption and not proof the AP is genuine. The security question is *where the authorized state is enforced* — gateway allowlist, controller session, RADIUS attribute, or controller-issued token. Everything below tests that boundary.

## 1. Stand Up a Captive-Portal Lab

**When to use:** Before touching a client network, you need a routed guest WLAN with a portal between clients and the WAN to study detection, authentication, and bypass behavior.

**Preconditions:** Two NICs (one upstream, one AP), hostapd + dnsmasq + openNDS, a host OS with IP forwarding.

1. Confirm the host is a router with two interfaces.

   ```bash
   ip -br addr
   sysctl net.ipv4.ip_forward
   ```

2. Enable forwarding and NAT for the upstream leg.

   ```bash
   sudo sysctl -w net.ipv4.ip_forward=1
   sudo iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
   ```

3. Create the guest L2 segment.

   ```bash
   sudo ip link add name vlan-guest type bridge
   sudo ip link set vlan-guest up
   sudo ip addr add 10.99.0.1/24 dev vlan-guest
   ```

4. Run dnsmasq to hand out addresses and point clients at the portal resolver.

   ```bash
   sudo dnsmasq -d -C /dev/null \
     --interface=vlan-guest --bind-interfaces \
     --dhcp-range=10.99.0.100,10.99.0.200,12h \
     --dhcp-option=3,10.99.0.1 \
     --dhcp-option=6,10.99.0.1 \
     --port=0
   ```

5. Install and configure openNDS so clients hit a walled garden and are intercepted.

   ```bash
   git clone https://github.com/openNDS/openNDS.git /opt/openNDS
   cd /opt/openNDS && sudo make && sudo make install
   ```

   Minimal `/etc/openNDS/fdns.conf` core:

   ```
   loglevel 1
   gatewayname openNDS
   maxclients 250
   ```

   Minimal `/etc/openNDS/gwmon.conf` (cpd/captive detection + walled garden):

   ```
   cpdnil
   fw
   ```

   Minimal `/etc/openNDS/uam.conf` (portal auth):

   ```
   uamserver https://openNDS/
   uamsecret secret
   uamallowed uamserver
   uamhomepage https://openNDS/
   uamport https
   uamradiusconf /etc/openNDS/uam_radius.conf
   ```

6. Start the service and confirm the interception points are listening.

   ```bash
   sudo systemctl enable --now opennds
   ss -lntup | grep -Ei 'openNDS|:2052|:53|:67'
   ```

7. Point the AP's guest SSID at the bridge and verify a client associates, gets a DHCP lease, and is transparently redirected.

   ```bash
   sudo hostapd /etc/hostapd/hostapd-guest.conf
   ```

8. From a client on the guest VLAN, confirm interception of plain HTTP and DNS.

   ```bash
   curl -sS -m 8 -D - -o /dev/null http://example.com/
   dig +short example.com @10.99.0.1
   ```

---

## 2. Detect and Fingerprint the Portal

**When to use:** First action on any unknown "the internet doesn't work" network — you need the interception mechanism, the walled-garden allowlist, and the portal stack.

1. Test the OS connectivity-check URLs. A non-expected status/body or a redirect to an unknown host means captive state.

   ```bash
   for u in http://captive.apple.com/hotspot-detect.html \
            http://connectivitycheck.gstatic.com/generate_204 \
            http://www.msftconnecttest.com/connecttest.txt \
            http://detectportal.firefox.com/success.txt; do
     echo "== $u"; curl -sS -m 8 -o /dev/null -w '%{http_code} %{redirect_url}\n' "$u"
   done
   ```

2. Diff a known-good response against the portal response to find the redirect signature.

   ```bash
   curl -sS -m 8 -D headers.txt -o body.html http://example.com/
   grep -Ei '^(HTTP/|location:|server:|set-cookie:)' headers.txt
   ```

3. Resolve the connectivity-check host. Portal DNS commonly returns the gateway's own IP.

   ```bash
   dig +short captive.apple.com
   dig +short connectivitycheck.gstatic.com
   ip neigh show
   ```

4. Enumerate the walled garden by checking what the portal allows through.

   ```bash
   for h in example.com github.com update.googleapis.com msftconnecttest.com; do
     printf '%s -> ' "$h"
     curl -sS -m 6 -o /dev/null -w '%{http_code} %{redirect_url}\n' "http://$h/" || echo fail
   done
   ```

5. Fingerprint the portal software from headers, page source, and TLS certificate.

   ```bash
   openssl s_client -connect portal.example:443 -servername portal.example </dev/null 2>/dev/null \
     | openssl x509 -noout -subject -issuer -dates -ext subjectAltName
   curl -sS -m 8 http://portal.example/ | grep -Eio '<title>[^<]*|powered by [a-z0-9 .-]+|vendor: *[a-z ]+' | head
   ```

6. Enumerate the portal's own services on the gateway.

   ```bash
   nmap -sV -p 1-1024,53,443,2052,3000,5000,8000,8080,8443,1812,1813 10.99.0.1
   ```

---

## 3. Map Where Authorization State Lives

**When to use:** After fingerprinting, before attempting bypass. You must know whether "authenticated" means a MAC allowlist entry, an IP lease, a cookie, a RADIUS session, or a controller token.

1. Authenticate legitimately once with a test account (or with the operator's cooperation).
2. Diff state on the client before and after login.

   ```bash
   ip addr show dev wlan0
   ip neigh show
   curl -sS -c cookies.txt -b cookies.txt -D - -o /dev/null http://portal.example/
   cat cookies.txt
   ```

3. Correlate client-side identifiers with what the network does to the client's traffic.

   ```bash
   sudo tcpdump -ni wlan0 -e -vv 'arp or icmp or (udp port 67 or 68)' | head -60
   ```

4. Watch the gateway's control plane. RADIUS/CAPM/CoA traffic reveals the state store.

   ```bash
   sudo tcpdump -ni any -s0 -w portal.pcap 'udp port 1812 or udp port 1813 or tcp port 1812 or portrange 1024-2048'
   tshark -r portal.pcap -Y 'radius' -T fields -e frame.time -e radius.code -e radius.attr.type -e radius.attr.value | head -40
   ```

5. Record the identifier set in a matrix. Anything appearing in exactly one column is a candidate impersonation target.

| Identifier | Seen where | Rotatable | Server-side validation | Notes |
|---|---|---|---|---|
| MAC (randomized per SSID) | DHCP/802.11 auth | Yes | Often none | Test private-MAC rotation |
| IPv4 lease | DHCP, gateway | Yes | Sometimes | Depends on lease binding |
| IPv6 SLAAC address | RA | Yes | Rarely | Independent auth path |
| Cookie/session token | Browser | Yes | Yes if signed | Test fixation/replay |
| RADIUS session id | Controller | No (server-issued) | Yes | Strongest case |

---

## 4. Test Authorization-Boundary Bypasses

**When to use:** When the identifier matrix shows weak binding — MAC/IP-only allowlists, or divergent IPv4/IPv6/DNS paths.

**Preconditions:** Agree in advance which classes are permitted to be tested; avoid disrupting paying clients.

### 4.1 MAC Impersonation
**When to use:** The portal's allowlist appears to be a MAC/IP pair with no server-side session.

1. Record the authorized station's MAC and IP.
2. Change the client MAC to the authorized one.

   ```bash
   sudo ip link set wlan0 down
   sudo macchanger -A wlan0
   ip link set wlan0 up
   ip neigh flush dev wlan0
   ```

3. Request the same IP the legitimate station held (if static/leased) and test reachability.

   ```bash
   sudo dhclient -r wlan0 && sudo dhclient wlan0
   curl -sS -m 8 -o /dev/null -w '%{http_code}\n' http://example.com/
   ```

4. Determine whether the gateway binds the MAC at the 802.11 layer or only in an IP allowlist — a WLC that only checks IP makes MAC spoofing sufficient; one that checks 802.11 auth/association is stronger.

### 4.2 Stale Lease Replay
**When to use:** The gateway authorizes by IPv4 address and the DHCP lease outlives the session.

1. Capture the authorized client's DHCP exchange.

   ```bash
   sudo tcpdump -ni wlan0 -vv 'udp port 67 or 68'
   ```

2. From a second station, request the same address before it is reclaimed.

   ```bash
   sudo dhclient -v -w wlan0
   ```

3. Test whether the gateway honors the address even though the lease owner changed.

### 4.3 Dual-Stack Divergence
**When to use:** The portal intercepts IPv4 but IPv6 bypasses the gateway entirely.

1. Confirm the client autoconfigures a global address.

   ```bash
   ip -6 addr show dev wlan0
   sysctl net.ipv6.conf.wlan0.disable_ipv6
   ```

2. Test reachability over IPv6 while IPv4 is unauthenticated.

   ```bash
   curl -6 -sS -m 10 -o /dev/null -w '%{http_code} %{remote_ip}\n' https://ipv6.google.com
   ping6 -c 3 2606:4700:4700::1111
   ```

3. If IPv6 works while the portal blocks IPv4, that is a bypass with no credential use — record it as a high-severity finding and check whether the portal can also enforce SLAAC (RA/DHCPv6 guard, ND proxying).

### 4.4 DNS Path Divergence
**When to use:** DNS is redirected to the portal resolver but the portal only proxies the allowlist; a different resolver may escape.

1. Compare client resolver behavior with the portal's own.

   ```bash
   dig +trace example.com
   dig @1.1.1.1 +short example.com
   ```

2. Attempt direct egress to a public resolver on port 53/443.

   ```bash
   nc -vz 1.1.1.1 53
   nc -vz 1.1.1.1 443
   ```

3. Test whether resolved-but-unwalled IPs are reachable.

   ```bash
   curl -sS -m 8 --resolve example.com:443:<ip> -o /dev/null -w '%{http_code}\n' https://example.com/
   ```

### 4.5 Walled-Garden Allowlist Abuse
**When to use:** The allowlist covers whole CDNs or update hosts that can proxy arbitrary content.

1. Enumerate allowed hosts from the portal's DNS/redirect behavior and TLS SNI observations.

   ```bash
   sudo tcpdump -ni wlan0 -s0 -w walled.pcap 'tcp port 443'
   tshark -r walled.pcap -Y 'tls.handshake.type==1' -T fields -e tls.handshake.extensions_server_name | sort -u
   ```

2. Probe allowed hosts for open proxy / path traversal / unrestricted CONNECT behavior.

   ```bash
   curl -sS -m 8 -x https://allowed.cdn.example:443 -o /dev/null -w '%{http_code}\n' http://example.com/
   curl -sS -m 8 "https://allowed.cdn.example/https://example.com/" -o /dev/null -w '%{http_code}\n'
   ```

3. Check whether the allowlist is enforced by hostname only — a mismatched Host/SNI pair may pass the filter.

   ```bash
   curl -sS -m 8 --resolve allowed.cdn.example:443:<ip> -H 'Host: example.com' -o /dev/null -w '%{http_code}\n' https://allowed.cdn.example/
   ```

### 4.6 Forced HTTPS / HSTS Bypass
**When to use:** The portal intercepts plain HTTP but the client is redirected to HTTPS where interception is not possible.

1. Test plain HTTP interception from a clean client.

   ```bash
   curl -sS -m 8 -D - -o /dev/null http://example.com/
   ```

2. Test whether the TLS interception CA is installed and whether the portal's HTTPS endpoint exposes the original URL in SNI or the HTTP layer.

   ```bash
   openssl s_client -connect example.com:443 -servername example.com </dev/null 2>/dev/null | grep -E 'subject=|issuer='
   ```

3. Attempt a direct IP connection with an explicit Host header — a portal that filters on host but allows IP literals can be bypassed.

   ```bash
   curl -sS -m 8 -k --resolve example.com:80:<ip> -H 'Host: example.com' -o /dev/null -w '%{http_code}\n' http://example.com/
   ```

4. Check whether preloaded HSTS/exclusion lists or a known captive-detection exemption reveals the bypass path.

   ```bash
   curl -sS -m 8 -o /dev/null -w '%{http_code}\n' http://captive.apple.com/hotspot-detect.html
   ```

### 4.7 Session Token Replay / Fixation
**When to use:** The portal issues a predictable or client-supplied session identifier.

1. Capture the login flow and the cookie set.

   ```bash
   curl -sS -c cookies.txt -b cookies.txt -D login_headers.txt -o /dev/null \
     -d 'username=TESTUSER&password=TESTPASS' http://portal.example/login
   grep -Ei 'set-cookie|location' login_headers.txt
   ```

2. Replay the session from a different client.

   ```bash
   curl -sS -b cookies.txt -o /dev/null -w '%{http_code}\n' http://example.com/
   ```

3. Try a fixed/predictable value before login and see if it is accepted after authentication (session fixation).

   ```bash
   curl -sS -H 'Cookie: session=1' -o /dev/null -w '%{http_code}\n' http://portal.example/login
   ```

---

## 5. Portal-Facing Web Testing

**When to use:** The portal exposes an HTTP application in addition to network-level enforcement; testing here is often higher value than the network bypass itself.

**Preconditions:** Test account; rate limits agreed; do not submit real payments.

1. Map the portal application.

   ```bash
   nmap -sV -p 80,443,8080,8443 portal.example
   curl -sS -m 10 -o /dev/null -w '%{http_code} %{redirect_url}\n' http://portal.example/
   ```

2. Enumerate login endpoints and parameters.

   ```bash
   curl -sS -m 10 http://portal.example/login | grep -Eio '<form[^>]*>|<input[^>]*>|action="[^"]*"'
   ```

3. Test the login for username enumeration and lockout behavior (bounded attempts only).

   ```bash
   curl -sS -m 10 -d 'username=invalid_user_zzz&password=invalid' -o r1.html -w '%{http_code}\n' http://portal.example/login
   curl -sS -m 10 -d 'username=TESTUSER&password=wrong' -o r2.html -w '%{http_code}\n' http://portal.example/login
   diff <(sed 's/[0-9]\{2,\}//g' r1.html) <(sed 's/[0-9]\{2,\}//g' r2.html) | head
   ```

4. Check whether the login enforces CSRF and secure cookie attributes.

   ```bash
   curl -sS -m 10 -c c2.txt -o /dev/null http://portal.example/login
   curl -sS -m 10 -b c2.txt -H 'Referer: http://evil.example/' -o /dev/null -w '%{http_code}\n' \
     -d 'username=TESTUSER&password=TESTPASS' http://portal.example/login
   grep -Ei 'set-cookie' c2.txt
   ```

5. Test for default/weak credentials on the portal and the underlying controller admin if exposed.

   ```bash
   curl -sS -m 10 -d 'username=admin&password=admin' -o /dev/null -w '%{http_code} %{redirect_url}\n' http://portal.example/login
   ```

6. Look for exposed management interfaces on the gateway and controller.

   ```bash
   nmap -sV -p 22,23,80,443,8080,8443,161,9090,3443 10.99.0.1
   ```

---

## 6. Radio-Side Observations

**When to use:** When the question is whether the AP/guest network itself leaks or mis-scopes state.

**Preconditions:** Adapter with monitor-mode support; regulatory-compliant channels.

1. Capture the beacon and identify the guest SSID, its BSSID, and vendor.

   ```bash
   sudo airmon-ng start wlan0
   sudo airodump-ng wlan0mon
   ```

2. Dump client probe/association frames for the guest SSID.

   ```bash
   sudo airodump-ng -w guest.pcap --bssid <BSSID> wlan0mon
   tshark -r guest.pcap -Y 'wlan.fc.type_subtype==0x0001' -T fields -e wlan.sa -e wlan.ssid | sort | uniq -c | sort -rn
   ```

3. Check for probe requests sent by other stations while the client is associated (pre-authentication style leakage).

   ```bash
   tshark -r guest.pcap -Y 'wlan.fc.type_subtype==0x0004' -T fields -e wlan.sa | sort -u
   ```

4. Test whether the guest SSID shares the same VLAN/key as the corporate SSID (a portal scoping failure).

   ```bash
   sudo airodump-ng wlan0mon
   sudo tshark -r guest.pcap -Y 'wlan.fc.type_subtype==0x0000' -T fields -e wlan.ssid -e wlan.bssid
   ```

---

## 7. Evidence and Reporting

**When to use:** Throughout — capture reproducibly, since bypass claims are frequently disputed.

| Artifact | Command / location |
|---|---|
| Pre-auth redirect proof | `curl -sS -D headers.txt -o body.html http://example.com/` |
| Portal fingerprint | `openssl s_client ... -servername portal` + page grep |
| Auth state diff | `ip addr`, `ip neigh`, cookie jar before/after login |
| Gateway control traffic | `tcpdump -w portal.pcap 'udp port 1812 or 1813'` |
| Bypass proof | `curl -6 ... https://ipv6.google.com` or replayed-cookie request |
| Radio capture | `airodump-ng -w guest.pcap` |

Write each finding as: **precondition → action → observed result → impact**. Example: *Precondition: portal authorizes on IPv4 address only, IPv6 RA permitted without authorization. Action: `curl -6 https://ipv6.google.com` from an unauthenticated client. Observed: HTTP 200 with full egress. Impact: complete bypass of onboarding/payment and per-client policy attribution.*

---

## 8. Remediation Checklist

| Weakness | Fix |
|---|---|
| MAC/IP-only allowlist | Enforce server-side session binding (RADIUS-issued session, controller token); treat 802.11 MAC as untrusted |
| IPv6 path not enforced | Apply the same portal/ND-proxy policy to IPv6; block direct egress at the gateway |
| DNS allowlist only | Enforce egress filtering at the gateway, not in the resolver |
| Walled garden too broad | Reduce to specific SNI/host pairs; require CONNECT proxying; block IP-literal access |
| HTTP not intercepted | Intercept TLS with a managed CA **and** enforce the portal for direct-IP egress |
| Session fixation | Server-generated session IDs, rotate on authentication, bind to MAC+IP |
| Weak admin credentials | Unique credentials, MFA on controller/admin, no management plane on the guest VLAN |
| No per-client attribution | Log identity→IP→MAC→session end-to-end with retention, expose revocation |

---

## 9. Notes on Method

- Work outward from the legitimate flow: authenticate once, then change exactly one variable per test (MAC, IP, DNS path, IP version, cookie, Host/SNI).
- Change one dimension at a time and re-run the same reachability check so attribution is unambiguous.
- Prefer passive collection first (`tcpdump`, `tshark`) — many findings are visible in the control-plane traffic without any active probing.
- Log every request with a timestamp and the exact command; portal UIs change often and screenshots alone are weak evidence.
- Stop immediately if a test risks charging a card, expiring another user's session, or disrupting a paying user.
