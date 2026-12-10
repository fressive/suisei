# iOS Interception Field Playbook

## Scope and mental model

Every technique here achieves one of two goals:

| Goal | Techniques | Does it defeat pinning? |
|---|---|---|
| Get device traffic into your proxy | iOS Wi-Fi proxy, transparent NAT, VPN redirect, Potatso | No |
| Make the device trust your CA | Profile install + trust toggle, simulator import | No |
| Accept the MITM certificate | Requires pinning bypass elsewhere | N/A |

Transparent redirection only solves plumbing. Pinned apps still fail TLS validation until pinning is separately bypassed.

---

## Burp CA installation on physical iOS devices

**When to use:** Any interception of HTTPS from a physical iPhone/iPad that lacks a jailbreak.

**Preconditions:** Burp CA exported; device on Wi-Fi with the tester's LAN reachable.

1. Set the proxy on the device: Settings → Wi-Fi → (network info) → Configure Proxy → Manual → Server = tester LAN IP, port = Burp listener (8080).
2. On the device browser open `http://burp` to download the certificate profile.
3. Install the downloaded profile: Settings → General → VPN & Device Management → PortSwigger CA → Install.
4. Enable trust: Settings → General → About → Certificate Trust Settings → toggle **PortSwigger CA** on.
5. Confirm the Burp listener is bound to the LAN interface, not `127.0.0.1`.
6. Validate: browse to an HTTPS site and check Burp's HTTP history for the host.

**Note:** Trust must be enabled explicitly. Profile installation alone yields "not trusted" TLS errors on iOS 13+.

---

## Burp Mobile Assistant

**When to use:** Repeat installs across many devices; want the CA + proxy + pinning templates applied in one flow.

1. Install Burp Mobile Assistant on the device from the App Store.
2. Connect the device to the tester machine over USB.
3. Open Burp → Proxy → Intercept → Proxy history, and open the Mobile Assistant flow from the Assistant tab.
4. Let the Assistant handle CA export, profile install, and trust toggle.
5. Verify trust in Settings → General → About → Certificate Trust Settings.

---

## Simulator CA installation and macOS proxy

**When to use:** Testing an app in the iOS Simulator; simulator shares the macOS network stack and proxy settings.

**Preconditions:** Xcode + Simulator installed; Burp running locally.

1. Export the CA: Burp → Proxy → Options → Export CA certificate → **Certificate in DER format**.
2. Drag the `.cer` file onto the Simulator window to install it.
3. Simulator → Settings → General → Profile → verify **PortSwigger CA** is present.
4. Simulator → Settings → General → About → Certificate Trust Settings → enable **PortSwigger CA**.
5. Configure the host proxy: System Preferences → Network → Advanced → Proxies → check **Web Proxy (HTTP)** and **Secure Web Proxy (HTTPS)**, set both to `127.0.0.1` port `8080`.
6. Click OK, then Apply.
7. Relaunch the app under test and confirm traffic appears in Burp HTTP history.

---

## Transparent proxying via OpenVPN + iptables REDIRECT

**When to use:** App ignores the iOS Wi-Fi proxy, or you need forced interception with no client-side configuration.

**Preconditions:** Linux gateway with OpenVPN; iOS connects to the VPN; Burp or mitmproxy bound to the VPN listener IP; Burp CA trusted on the device (see CA installation section).

1. Run the OpenVPN server; confirm client traffic arrives on `tun0`:

```
ip addr show tun0
```

2. Bind Burp or mitmproxy to the VPN listener IP on port `8080`.
3. Enable invisible proxying: Burp → Proxy → Options → Edit listener → Request handling → **Support invisible proxying**.
4. Redirect TCP 80/443 arriving on `tun0` into the local listener:

```
# Redirect VPN client traffic into the local interception proxy
iptables -t nat -A PREROUTING -i tun0 -p tcp --dport 80 -j REDIRECT --to-ports 8080
iptables -t nat -A PREROUTING -i tun0 -p tcp --dport 443 -j REDIRECT --to-ports 8080

# Allow VPN client traffic to egress back to the Internet
iptables -t nat -A POSTROUTING -s 10.8.0.0/24 -o eth0 -j MASQUERADE
```

5. Replace the `10.8.0.0/24` source range with the actual VPN client subnet — do not assume a fixed `/24`.
6. Confirm the rules landed:

```
iptables -t nat -L PREROUTING -n -v
iptables -t nat -L POSTROUTING -n -v
```

**Constraints:** Redirecting 443 only works for apps trusting the installed CA, or where pinning was already bypassed. mitmproxy substitutes directly if bound to the VPN listener IP with transparent-mode requirements met.

---

## Transparent proxying via MikroTik RouterOS dst-nat

**When to use:** You control the wireless router and want a one-click interception toggle for a phone, tablet, or IoT device that has no proxy configuration UI.

**Preconditions:** MikroTik hosts the test Wi-Fi and provides internet; tester laptop on the same Wi-Fi running Burp on its LAN IP; device joins that Wi-Fi.

1. Identify the laptop's LAN IP (example `192.168.23.10`) and the device IP (example `192.168.23.50`).
2. Bind the Burp listener to the laptop LAN IP, port `8123` — not `127.0.0.1`.
3. Enable invisible proxying on that listener: Burp → Proxy → Options → Edit listener → Request handling → **Support invisible proxying**.
4. Create the address list entry, initially disabled:

```
# Address list entry (can be kept disabled until needed)
/ip firewall address-list add list="Proxy me!" address=192.168.23.50 comment="iPad" disabled=yes
```

5. Add the redirect rule:

```
# Redirect HTTP/HTTPS from listed clients into Burp
/ip firewall nat add chain=dstnat src-address-list="Proxy me!" protocol=tcp dst-port=80,443 action=dst-nat to-addresses=192.168.23.10 to-ports=8123
```

6. Add the masquerade rule so connection tracking keeps the return path stable:

```
# Masquerade packets sent to Burp so replies map back to the original client
/ip firewall nat add chain=srcnat protocol=tcp dst-address=192.168.23.10 dst-port=8123 action=masquerade
```

7. Enable the address-list entry to start interception; disable it to stop.
8. If the device has IPv6, block or separately intercept IPv6 — otherwise it bypasses the IPv4-only NAT rules.

**Coverage gaps:** Only traffic matching the NAT rule is captured. QUIC/UDP, other TCP ports, and IPv6 need explicit blocking or extra interception rules.

---

## Automating the RouterOS toggle via REST API

**When to use:** You want the interception toggle driven from a script, hotkey, hardware button, or test harness.

**Preconditions:** RouterOS REST API reachable on the management web server (HTTPS on 8291 by default); API access enabled for the admin user.

1. Look up the entry ID by its unique comment:

```
ID=$(curl -s -u admin:yourpass \
-X GET 'https://192.168.23.1/rest/ip/firewall/address-list' \
-H 'Content-Type: application/json' \
| jq -r '.[] | select(.comment == "iPad") | .[".id"]')
```

2. Patch `disabled` to enable interception:

```
curl -k -u admin:yourpass \
-X PATCH "https://192.168.23.1/rest/ip/firewall/address-list/$ID" \
-H 'Content-Type: application/json' \
--data '{ "disabled": "false" }'
```

3. Toggle back with `'{ "disabled": "true" }'`.
4. Sanity check `echo "$ID"` returns a non-empty string before patching; a blank ID patches the wrong URL.

---

## Flutter iOS apps that ignore the system proxy

**When to use:** Flutter app traffic never reaches Burp despite a correct Wi-Fi proxy and trusted CA. Flutter's networking runs in Dart `HttpClient` / BoringSSL rather than `NSURLSession`, so the system proxy is not honored.

**Preconditions:** Potatso installed on the device; Potatso requires **iOS 17.0 or later** per the App Store listing. For older iOS, use any equivalent VPN-based transparent forwarding tool that can send device traffic to Burp/mitmproxy.

1. Complete the normal path first: Wi-Fi proxy set and Burp CA installed and trusted.
2. Confirm the app's hosts are absent from Burp's HTTP history.
3. Install Potatso from the App Store and create a manual HTTP proxy profile:

```
Type: HTTP
Host:
Port:
```

Fill Host with the Burp listener address and Port with the listener port.

4. Enable **Support invisible proxying** on that Burp listener: Proxy → Options → Edit listener → Request handling.
5. Connect the device through the Potatso profile so traffic is routed via the VPN/network layer rather than the app's own proxy handling.
6. Relaunch the Flutter app and confirm requests now reach Burp.

**Constraint:** Recovers visibility only. Flutter apps with hardcoded certificate/public-key validation still require binary patching or instrumentation.

---

## Jailbroken device: SSH over USB with iproxy

**When to use:** Jailbroken device you can SSH into; want Burp reachable from the device without touching Wi-Fi settings.

**Preconditions:** `libimobiledevice`/`iproxy` installed; device jailbroken with OpenSSH running; `usbmuxd` working.

1. Forward the device SSH port to localhost:

```
iproxy 2222 22
```

2. Open a reverse forward so the device's port 8080 reaches Burp on the tester machine:

```
ssh -R 8080:localhost:8080 root@localhost -p 2222
```

3. Set the device's Wi-Fi proxy to Manual with server `localhost` port `8080`.
4. Relaunch the app and verify traffic in Burp HTTP history.

---

## Non-HTTP traffic capture with Wireshark over RVI

**When to use:** Need packets that never reach Burp (non-HTTP protocols, cert pinning failures, custom sockets).

**Preconditions:** macOS with Wireshark installed; `rvictl` from `libimobiledevice`; device connected via USB.

1. Connect the device to the macOS host over USB.
2. Start the Remote Virtual Interface and note the UDID:

```
$ rvictl -s
Starting device [SUCCEEDED] with interface rvi0
```

3. In Wireshark, select the `rvi0` interface and start the capture.
4. Filter to a specific host when triaging:

```
ip.addr == 192.168.23.50
```

**Alternative when USB is unavailable:** route the device through a Wi-Fi network that supports client-to-client traffic so Burp can reach the device directly.

---

## Invisible proxying (listener requirement)

**When to use:** Any transparent redirect (iptables, RouterOS dst-nat, Potatso) — the client sends direct-origin requests, not proxy-style `CONNECT`/absolute-URI requests.

1. Burp → Proxy → Options → Edit listener → select the listener bound to the LAN/VPN IP.
2. Request handling → tick **Support invisible proxying**.
3. Repeat for every listener used in the redirect path.
4. Confirm the listener is bound to an address reachable by the device (LAN IP or VPN IP), never `127.0.0.1`.

---

## Precondition checklist per technique

| Technique | Device-side requirement | Host-side requirement | Pins bypassed? |
|---|---|---|---|
| Wi-Fi proxy | Wi-Fi proxy set, CA installed + trusted | Burp listener on LAN IP | No |
| Simulator | CA imported + trust toggled, macOS proxy to 127.0.0.1:8080 | Burp local | No |
| OpenVPN + iptables | VPN profile, CA trusted | tun0, NAT rules, invisible proxying on | No |
| MikroTik dst-nat | Join test Wi-Fi, CA trusted | dstnat/srcnat rules, IPv6 handled | No |
| RouterOS REST toggle | Address-list entry | API access enabled | No |
| Potatso / Flutter | iOS 17.0+, CA trusted | Invisible proxying on listener | No |
| iproxy SSH | Jailbreak + OpenSSH | usbmuxd, reverse forward | No |
| Wireshark RVI | USB connection | rvictl, Wireshark | N/A |
