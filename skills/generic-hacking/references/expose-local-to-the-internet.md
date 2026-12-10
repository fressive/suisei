# Field Playbook: Exposing Local Services to the Internet

**Scope:** Publish local TCP ports and local HTTP services through public relays or self-hosted tunnels. Requires only a client on the *local* host; the remote peer installs nothing (except where noted).

**Preconditions common to all techniques:**
- The service must already be bound and listening locally (verify with `ss -ltnp`).
- Outbound TCP/443 (and/or 22) from the local host to the relay.
- A public callback URL reachable from the target network, and a stable way to rotate it if the tunnel is banned.
- For relays with accounts: obtain the auth token *before* starting the tunnel.
- Reachability of the published URL from the operator's own box is a prerequisite for confirming success.

---

## Serveo

**When to use:** No account needed and no local install beyond an SSH client; want an HTTP(S) URL or a raw TCP port for a single session.

**Preconditions:** OpenSSH client; the target local port must be free of "port forwarding is not allowed" server-side policy; anonymous sessions are short-lived with connection limits.

**Steps:**
1. Confirm the local listener exists: `ss -ltnp | grep 4444`.
2. Request a random public TCP port mapped to a local port:
   ```bash
   ssh -R 0:localhost:4444 serveo.net
   ```
3. Expose a local web service over an anonymous HTTPS URL:
   ```bash
   ssh -R 80:localhost:3000 serveo.net
   ```
4. Read the assigned URL/port from the SSH session banner and validate it from a separate host with `curl -sk https://<assigned-host>/`.

**Limits:** Choosing a *specific* public TCP port requires a paid account; anonymous sessions carry short time and connection limits.

---

## SocketXP

**When to use:** Need both TCP and HTTP tunnels from one vendor with a stable, account-backed URL.

**Preconditions:** SocketXP account + portal token; agent installed/authenticated locally before connecting.

**Steps:**
1. Install the agent and authenticate it with the portal token (per getting-started guide).
2. Open a TCP tunnel to a local SSH port:
   ```bash
   socketxp connect tcp://localhost:22
   ```
3. Open an HTTP tunnel to a local web service:
   ```bash
   socketxp connect http://localhost:8080
   ```
4. Record the assigned public endpoint and verify: `curl -sS http://<assigned-host>/` or `nc -vz <assigned-host> <assigned-port>`.

---

## Ngrok

**When to use:** Mature tooling, web dashboard and request replay; free tier is enough for HTTP.

**Preconditions:** Account token in `~/.config/ngrok/ngrok.yml` or `NGROK_AUTHTOKEN`. **TCP endpoints require a reserved TCP address on the account.** The free tier also requires a valid payment method on file (the FAQ states it is not charged).

**Steps:**
1. Verify auth and see the assigned public URL:
   ```bash
   ngrok config check
   ngrok http 8000 --log stdout
   ```
2. Expose a raw TCP service:
   ```bash
   ngrok tcp 9000
   ```
3. For TCP, reserve the endpoint first (Account → Endpoints → reserve TCP address), then pass the reserved address to `ngrok tcp <port> <reserved-addr>`.
4. Validate from a second host: `ngrok http <port>` URL via `curl`, TCP via `nc -vz <host> <port>`.

**Operational note:** If the public URL is blocked on the target network, restart the agent to rotate the hostname, or reserve a fixed subdomain/TCP address.

---

## Telebit

**When to use:** Legacy relay; HTTPS forwarding and raw TCP without an account.

**Preconditions:** Telebit.js CLI installed locally; availability depends on the deployment and relay — confirm the relay is alive before relying on it.

**Steps:**
1. Expose a local web service over HTTPS:
   ```bash
   /Users/username/Applications/telebit/bin/telebit http 3000
   ```
2. Expose a raw TCP service, optionally pinning the remote port:
   ```bash
   /Users/username/Applications/telebit/bin/telebit tcp 9000
   ```
3. Capture the printed public URL and verify from outside: `curl -sk https://<host>/`.

**Operational note:** Legacy tooling with uneven reliability; keep a fallback relay (Serveo, Cloudflare Quick Tunnel) ready.

---

## LocalXpose

**When to use:** HTTP with a claimable subdomain; TCP available on paid plans.

**Preconditions:** LocalXpose account + access token. **TCP tunneling is a paid-plan capability**; the free plan covers personal/light commercial use only.

**Steps:**
1. Authenticate the CLI with the account token (per vendor onboarding).
2. Open an HTTP tunnel:
   ```bash
   loclx tunnel http --to 8989
   ```
3. Open a raw TCP tunnel (paid plan):
   ```bash
   loclx tunnel tcp --to 4545
   ```
4. Verify the tunnel from a separate network: `curl -sS http://<assigned-subdomain>/` or `nc -vz <host> <port>`.

---

## Expose

**When to use:** Self-hosted or shared public sharing server with explicit TCP support on PRO.

**Preconditions:** `expose` client binary. **`share-port` (raw TCP) requires a PRO account.**

**Steps:**
1. Publish a local HTTP service:
   ```bash
   ./expose share http://localhost:3000
   ```
2. Publish a raw TCP service (PRO):
   ```bash
   ./expose share-port 4444
   ```
3. Note the printed share URL, then confirm reachability externally:
   ```bash
   curl -sS http://<share-host>/<token>
   nc -vz <share-host> <port>
   ```

---

## Localtunnel

**When to use:** Zero-install, one-liner HTTP exposure for quick validation.

**Preconditions:** Node.js + npm (npx). Public server assigns a subdomain and often requires an interstitial page acceptance.

**Steps:**
1. Start the tunnel:
   ```bash
   npx localtunnel --port 8000
   ```
2. Record the assigned `*.loca.lt` URL.
3. Open the URL in a browser and click through the tunnel interstitial ("Click to Continue") to unblock the client.
4. Validate with `curl -sS http://<assigned-subdomain>.loca.lt/`.

**Operational note:** HTTP only. The interstitial must be accepted per session/client; scripts may see the interstitial body instead of the target response.

---

## Cloudflare Tunnel (cloudflared)

**When to use:** Best default for HTTP(S) exposure: anonymous Quick Tunnels need no account; named tunnels give stable DNS, Access policies, and production-grade routing.

**Preconditions:**
- `cloudflared` binary installed on the local host.
- Quick Tunnel: no account; anonymous and temporary; **200 concurrent-request limit; no Server-Sent Events (SSE) support**.
- Named tunnel: Cloudflare account with a domain on the account, and `cloudflared tunnel login` run on the local host.
- **TCP/SSH/RDP routes published via Cloudflare require `cloudflared` on the connecting client** — they do *not* satisfy a "no client install on the far side" requirement for raw TCP.

**Steps — Quick Tunnel (HTTP/HTTPS):**
1. Start an anonymous tunnel to a local web service:
   ```bash
   cloudflared tunnel --url http://localhost:8080
   ```
2. Copy the random `*.trycloudflare.com` URL and verify: `curl -sS https://<random-host>/`.

**Steps — Named tunnel with DNS:**
3. Authenticate:
   ```bash
   cloudflared tunnel login
   ```
4. Create the tunnel and bind it to a hostname:
   ```bash
   cloudflared tunnel create my-tunnel
   cloudflared tunnel route dns my-tunnel app.example.com
   ```
5. Write `tunnel.yml` with the tunnel UUID, a `credentials-file:` credential, and one or more `ingress:` rules (hostname → `service: http://localhost:3000`), then run it:
   ```bash
   cloudflared tunnel --config tunnel.yml run my-tunnel
   ```
6. Verify the public hostname resolves and serves the app: `curl -sS https://app.example.com/`.

**Optional:** Deploy the connector as a service or in Docker; apply Cloudflare Access policies (email, SSO, service tokens) in front of the published hostname.

**Operational note:** Rotate the Quick Tunnel by restarting `cloudflared` to get a new random hostname.

---

## Tailscale Funnel / Serve

**When to use:** Tailnet-only sharing (Serve) or public sharing (Funnel) of HTTP and TCP; funnels keep the client on the tailnet.

**Preconditions:** Tailscale node installed and logged in on the local host; `sudo` for the `serve`/`funnel` subcommands. **Funnel's raw TCP mode is restricted to ports 443, 8443, and 10000.**

**Steps:**
1. Share a local web service inside the tailnet only:
   ```bash
   sudo tailscale serve 3000
   ```
2. Publish it publicly over HTTPS on port 443:
   ```bash
   sudo tailscale funnel --https=443 localhost:3000
   ```
3. Publish raw TCP (e.g. local SSH), choosing an allowed port:
   ```bash
   sudo tailscale funnel --tcp=10000 tcp://localhost:22
   ```
4. Persist the configuration without keeping a foreground process:
   ```bash
   sudo tailscale serve --bg 3000
   sudo tailscale funnel --bg --https=443 localhost:3000
   ```
5. Audit what is publicly reachable:
   ```bash
   tailscale funnel status
   ```
6. Verify from outside the tailnet: `curl -sS https://<tailnet-hostname>/` and `nc -vz <tailnet-hostname> 10000`.

**Operational note:** For HTTPS Funnel targets, Tailscale terminates TLS on the local node before forwarding to the local service — the local service should speak plain HTTP.

---

## Fast Reverse Proxy (frp)

**When to use:** Self-hosted relay where you control both ends: deterministic remote ports/domains, no third-party vendor, works well behind NAT/firewall.

**Preconditions:** A public server with a routable IP; `frps` running there with a token (`auth.token`) and a `frpc.toml` on the local host referencing the same token. Remote port must be free on `frps`.

**Steps:**
1. On the public server, start the server with a config that sets `bindPort`, `auth.token`, and `allowPorts`:
   ```bash
   frps -c frps.toml
   ```
2. On the local host, create `frpc.toml` with `serverAddr`, `serverPort`, `auth.token`, and a proxy entry (e.g. `type = "tcp"`, `localPort = 4444`, `remotePort = 4444`).
3. Start the client and confirm the proxy registers:
   ```bash
   frpc -c frpc.toml
   ```
4. Validate from a third host: `nc -vz <public-ip> 4444`.

**Operational note:** Exposing `frps` on the internet exposes it — firewall the control port to known client IPs, keep `auth.token` strong, and pin `allowPorts` rather than allowing the full range.

---

## Selection Matrix

| Technique | HTTP | Raw TCP | Account required | Remote install needed | Deterministic endpoint |
|---|---|---|---|---|---|
| Serveo | Yes (HTTPS) | Yes (random port) | No | No | No |
| SocketXP | Yes | Yes | Yes (token) | No | Account-backed |
| Ngrok | Yes | Yes (reserved addr) | Yes + payment method on free tier | No | Reserved domain/address |
| Telebit | Yes (HTTPS) | Yes | No | No | No |
| LocalXpose | Yes | Yes (paid plan) | Yes | No | Claimable subdomain |
| Expose | Yes | Yes (PRO) | Yes for PRO | No | Share token URL |
| Localtunnel | Yes | No | No | No | Subdomain (interstitial) |
| Cloudflare Quick | Yes | No | No | No | Random `trycloudflare` host |
| Cloudflare Named | Yes | Yes (needs cloudflared client) | Yes + domain | Yes for raw TCP | Yes (own DNS) |
| Tailscale Funnel | Yes | Yes (443/8443/10000 only) | Yes | No | Yes (tailnet hostname) |
| frp | Yes | Yes | Self-hosted | No | Yes (own ports/domains) |

---

## Verification Checklist

| Step | Command | Pass criterion |
|---|---|---|
| Local listener up | `ss -ltnp | grep <port>` | Process bound on the intended port |
| Tunnel registered | vendor client log / `tailscale funnel status` | Proxy/tunnel shown as active |
| Public HTTP reachable | `curl -sk https://<host>/` | Response body matches local service |
| Public TCP reachable | `nc -vz <host> <port>` | TCP handshake succeeds from off-site |
| Raw-TCP no-client check | `nc -vz <host> <port>` from a stock box | Fails only for Cloudflare TCP routes (cloudflared required on client) |

---

## Operational Notes

- **Rotation:** Serveo, Localtunnel, Cloudflare Quick, and ngrok free tunnels change hostname on restart; use a named/claimed endpoint when the URL must survive a restart.
- **Data path:** All of these are HTTP/TLS or raw TCP relays — no UDP support except LocalXpose's plan claims; prefer SSH/WireGuard-based transport for a full network path between two hosts you control.
- **Server-side filtering:** Target-side WAF/proxy rules apply to the *published* request; expect filters keyed on the relay's Host header (e.g. `*.trycloudflare.com`, `*.loca.lt`, `*.ngrok.io`).
- **Hygiene:** Never expose raw administrative services (SSH, RDP, databases) on a shared free relay — the URL/port is guessable and unencrypted relays may log traffic.
- **Fallback order:** Cloudflare Quick Tunnel → ngrok → Serveo → Tailscale Funnel → self-hosted frp, keeping a second relay configured before the first is banned.
