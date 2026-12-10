# Offensive Privacy, Attribution Evasion and OPSEC — Field Playbook

**Scope and authorization.** Every procedure below is for owned lab systems, engagement-scoped infrastructure, or synthetic identities under a signed scope of work. Never execute against third-party assets, bypass KYC/sanctions controls, or conceal criminal proceeds. Unauthorized access is criminalized in most jurisdictions (e.g. 18 USC §1030, UK CMA 1990 §1, EU Directive 2013/40/EU). Preconditions are stated per technique; a step that depends on an unpatched version, a specific config flag, or a specific access level is worthless without them.

**Research cutoff:** 8 Sep 2026. Re-verify provider availability, cash/prepaid thresholds, SIM registration rules, and crypto regulation before relying on any value below.

---

## Adversary objective mapping

| Objective | Technique families | Defensive question |
|---|---|---|
| Hide operator origin | VPN/Tor, external + multi-hop proxies, residential/mobile exits, ORBs, satellite | Is the last-hop an actor asset, unwitting victim, or short-lived relay? |
| Keep real C2 undiscoverable | Redirectors, CDNs, domain fronting, dead-drop resolvers, dynDNS, fast flux | Which stable behavior survives IP/domain rotation? |
| Borrow trust/reputation | Compromised servers, routers, cloud/web-service accounts, domain shadowing | Is a reputable asset deviating from its historical baseline? |
| Cross physical/network boundary | Nearest-neighbor Wi-Fi pivots, on-site drops, rogue peripherals, cellular backhaul | What new radio, device, switchport, or outbound tunnel appeared? |
| Separate human from operation | Personas, account/device compartmentation, cover comms, procurement separation | Which recovery field, browser, schedule, language, payment, or admin event joins personas? |
| Obscure funding/cash-out | Mules/nominees, prepaid value, mixers, CoinJoin, peel chains, chain hopping, OTC | Where do on-chain and off-chain identity records reconnect? |

ATT&CK anchors: T1583 Acquire Infrastructure, T1584 Compromise Infrastructure, T1585/T1586 Accounts, T1090 Proxy, T1568 Dynamic Resolution, T1102 Web Service.

---

## Threat model and observer analysis

**When to use:** first, before selecting any tooling — for every engagement or long-lived operation.

1. Inventory assets at risk: identity, location, destinations, message content, social graph, payment data, client-side source infra, stored evidence.
2. Enumerate observers: local Wi-Fi operator, ISP/carrier, VPN/Tor entry and exit, DNS resolver, target web app, ad network, cloud host, issuer, merchant, exchange, employer, government.
3. List correlation handles: IP, account/recovery fields, phone number, device IDs, cookies, browser fingerprint, time zone, payment instrument, shipping address, writing style, transaction graph, physical presence, cameras.
4. Classify observer capability and horizon: passive commercial tracking vs. an adversary able to subpoena, seize endpoints, or watch both ends of a connection.
5. Score failure cost: embarrassment, account suspension, client harm, financial loss, physical danger, legal exposure.
6. Choose the smallest sustainable control set. A plan routinely bypassed is weaker than a simple plan applied consistently.

| Property | Meaning | Typical failure |
|---|---|---|
| Confidentiality | Outsiders cannot read content | Metadata still identifies parties |
| Privacy | Disclosure limited to necessity | Provider retains more than expected |
| Pseudonymity | Stable non-public identity | Recovery email, payment, IP, photo, style links it |
| Anonymity | Observer cannot single out actor | Login, fingerprint, timing, location, transaction correlation |
| Unlinkability | Actions not attributable to one actor | Reused identifiers, simultaneous activity, shared infra |
| Security | Systems resist compromise | A secure but identified account stays non-anonymous |

---

## VPN egress

**When to use:** fast, client-approved egress for authorized red-team engagements. Does not solve endpoint compromise, account identity, or provider-side attribution.

**Preconditions:** engagement-scoped account; client-approved exit IP allowlist; VPN client supports a specific config (WireGuard/OpenVPN); egress must not traverse production corporate identity (separate device/profile, separate DNS).

1. Create a dedicated egress identity, separate from any personal or corporate account. Never reuse an account that has ever touched client production with an anonymity goal.
2. Export a WireGuard profile and pin it to the engagement.

```bash
wg-quick up ./engagement.conf
curl -s https://api.ipify.org; echo
```

3. Confirm the exit is the expected client-approved address, not a shared commercial VPN pool.

```bash
curl -s https://checkip.amazonaws.com
dig +short myip.opendns.com @resolver1.opendns.com
```

4. Validate DNS egress path and check for leaks.

```bash
dig +short whoami.cloudflare @1.1.1.1
dig +short whoami.akamai.net @8.8.8.8
```

5. Pin DNS to the resolver you selected; disable IPv6 if the exit is IPv4-only and the endpoint may leak a v6 path.

```bash
sudo sysctl -w net.ipv6.conf.all.disable_ipv6=1
```

6. Log the exit IP, tunnel start/stop times, and DNS resolver to the engagement log.

**Verification / failure test:** kill the tunnel while a browser session stays open — confirm traffic fails closed rather than falling back to the local ISP path.

---

## Tor Browser and SOCKS proxying

**When to use:** stronger web anonymity against a target's network observer; command-line egress for tooling.

**Preconditions:** Tor Browser ≥ 13.x or `tor` ≥ 0.4.7 with a valid circuit; Tor Browser keeps the security level at the highest level and refuses to run if the user lowers it.

1. Start Tor Browser, confirm the circuit is established, and only then browse.

```bash
curl -s https://check.torproject.org/api/ip
```

2. For CLI tooling, use a local SOCKS proxy with remote DNS (hostname resolution must leave the local machine).

```bash
tor --SocksPort 9050 --ControlPort 9051 &
curl -s --socks5-hostname 127.0.0.1:9050 https://ifconfig.co
```

3. Route bulk transfers over Tor rather than the workstation's normal route.

```bash
rsync -e "scp -o ProxyCommand='nc -X 5 -x 127.0.0.1:9050 %h %p'" -a ./payload/ operator@dest:
```

4. Disable WebRTC and non-Tor UDP egress in the browser profile; confirm no DNS query escapes.

```bash
dig +short example.com @9.9.9.9
```

5. Never mix authenticated sessions (personal mail, banking, corporate SSO) into the same circuit context.

**Verification / failure test:** load a WebRTC leak test page and a fingerprint-consistency check in two separate circuits — both must report the same anonymity set and no local IP.

---

## Amnesic operating system (Tails)

**When to use:** an operation must leave no persistent local state on the host.

**Preconditions:** ≥ 4 GB USB, Tails 6.x on a host with a supported bootloader; verify the image signature before first boot.

1. Write and verify the image.

```bash
tailscale-amnesic  # (reference only)
sudo dd if=tails-amd64.img of=/dev/sdX bs=4M status=progress conv=fsync
```

2. Boot with the "verify" option and confirm all media checks pass.
3. Perform the task with no persistence enabled; exit and power off.
4. Wipe the USB after the session.

```bash
sudo wipefs -a /dev/sdX
```

**Verification / failure test:** after shutdown, re-mount the media on a separate machine and confirm no browser history, no downloaded files, no keys.

---

## Compartmentalized identity compartments (Whonix / Qubes)

**When to use:** persistent work that must be split into non-linkable contexts (client work vs. research vs. personal).

**Preconditions:** Qubes ≥ 4.2 with `qvm-run`/`qvm-ls` available; Whonix ≥ 17 with separate `sys-whonix`/`workstation` domains. Distinct contexts require distinct *user accounts and payments*, not merely distinct VMs.

1. Create one Qube per context; never bridge them.
2. Keep a strict one-way flow of data.

```bash
qvm-ls
qvm-run work-pentest -- bash -c 'ls -la ~/'
qvm-copy work-pentest research -- 'notes.txt'
```

3. Set per-context DNS and exit; verify no compartment shares a credential.
4. Log compartment creation and cross-compartment transfers.

**Verification / failure test:** attempt an IP or credential reuse audit across compartments — every repeated identifier is a finding to fix before the operation starts.

---

## Split relays, bridges, onion services, OHTTP

**When to use:** the target's egress is fingerprinted by exit IP; you need per-destination or per-operator unlinkable paths.

**Preconditions:** a controlled upstream path you own (owned VPS/ISP line or a client-approved relay), Tor ≥ 0.4.7 for bridge support, `obfs4proxy`/`snowflake` client on both ends.

1. Run a bridge on infrastructure you own.

```bash
obfs4proxy /usr/bin/tor /etc/tor/torrc
```

2. Point the client at the bridge via a `Bridge` line and confirm a non-default Tor fingerprint.

```bash
tor --SocksPort 9050 --ControlPort 9051 -f /etc/tor/torrc
echo "GETINFO status/circuit-status" | nc 127.0.0.1 9051
```

3. Publish an onion service for C2 and record its address out-of-band.

```bash
# /etc/tor/torrc
HiddenServiceDir /var/lib/tor/engage_service
HiddenServicePort 443 127.0.0.1:8443
```

4. Serve an OHTTP relay for clients that cannot run Tor; confirm the gateway only forwards to your own origin.

```bash
curl -v https://relay.owned.example/ -H 'X-Forwarded-Host: origin.owned.example'
```

5. Verify onion reachability from an unrelated network.

```bash
curl -s --socks5-hostname 127.0.0.1:9050 http://engage_service.onion:443/
```

**Verification / failure test:** from three different networks, confirm the client-visible destination address differs each time while the operator's identity stays behind your own relay.

---

## Redirector and domain fronting (authorized emulation)

**When to use:** you own both the CDN account and the origin, and you need to model fronting-based detection. Only valid where the scope explicitly permits CDN resources.

**Preconditions:** a CDN account you own, a custom domain on it, an origin service under your control, and written authorization to use the CDN provider's shared infrastructure.

1. Point `cdn.owned.com` at the CDN and `origin.owned.com` at your own server.
2. Emulate fronting: TLS SNI = shared CDN host, HTTP `Host` = origin host.

```bash
curl -vk --resolve cdn.owned.com:443:203.0.113.10 \
  -H 'Host: origin.owned.com' https://cdn.owned.com/ -o /dev/null
```

3. Confirm which host the CDN routes by and whether the shared-host header survives.
4. Capture the defender-visible artifacts (TLS SNI, HTTP Host, CDN edge POP, JA3/JA4).

**Verification / failure test:** from a monitor in your own network, confirm the TLS SNI and HTTP Host differ — that divergence is the detection hook defenders should alert on.

---

## Fast flux and dead-drop resolvers (lab emulation)

**When to use:** modeling DNS-based discovery resilience against your own authoritative servers.

**Preconditions:** your own authoritative DNS (e.g. `ns1.owned.example` on a lab VPS), a public suffix delegated to you, a registrar that permits NS delegation.

1. Generate rotating A records.

```bash
for i in $(seq 1 60); do echo "$i.$i.1.1 flux.owned.example."; done > /tmp/zone.db
```

2. Publish and confirm rotation.

```bash
dig +short flux.owned.example @ns1.owned.example
```

3. Implement a TXT dead-drop resolver.

```bash
dig +short dead.owned.example TXT @ns1.owned.example
curl -s --data-binary @payload.bin https://ns1.owned.example/dead-drop/publish
```

4. Compare low-TTL flux vs. high-TTL single-A behavior; note the TTL that makes enumeration expensive.

**Verification / failure test:** measure how many queries an observer needs to enumerate the full record set — high entropy in the record set, not the count, is what matters.

---

## Rogue wireless pivot (owned lab)

**When to use:** emulating nearest-neighbor Wi-Fi pivot techniques against your own test network.

**Preconditions:** dedicated lab AP with monitor-mode support, `hostapd` ≥ 2.9, `airmon-ng`/`aireplay-ng` from aircrack-ng ≥ 1.6, and a physically isolated lab SSID.

1. Create an isolated lab SSID and bring up the rogue AP.

```bash
airmon-ng start wlan0
cat > /etc/hostapd/hostapd.conf <<'EOF'
interface=wlan0
driver=nl80211
ssid=LAB-ENGAGEMENT-TEST
hw_mode=g
channel=6
EOF
hostapd -dd /etc/hostapd/hostapd.conf
```

2. Model client deassociation in the lab only.

```bash
aireplay-ng -0 1 -a 00:11:22:33:44:55 -c 00:11:22:33:44:66 wlan0
```

3. Pivot through the lab AP to a lab subnet.

```bash
iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
sysctl -w net.ipv4.ip_forward=1
```

**Verification / failure test:** on the defender side, confirm the switchport, DHCP lease, and WLC logs show a new BSSID/STA pair, and that the AP's own outbound tunnel is flagged.

---

## Rogue peripheral / BLE and USB drop device (owned lab)

**When to use:** modeling covert drop hardware on assets you own.

**Preconditions:** lab laptop with spare USB port, `bettercap` ≥ 4.x or `blejack`, and a disposable test target.

1. Enumerate lab BLE devices only.

```bash
bettercap -eval "ble.recon"
```

2. Classify the device without writing to it.

```bash
blejack sniff
```

3. Model a HID drop in an isolated lab bench: prepare a signed test payload and record the host's `journalctl` USB events.

```bash
sudo journalctl -k -f | grep -i usb
```

**Verification / failure test:** confirm the endpoint produced `usbhid`/HID-class events, and that an EDR rule fires on the keyboard HID descriptor pairing with a new device instance.

---

## Cellular backhaul and satellite link (lab / authorized)

**When to use:** emulating alternative backhaul for a field node that must survive a fixed-line cut.

**Preconditions:** a modem supported by `modemmanager` ≥ 1.18 (`mmcli` present), or an authorized satellite terminal account; for amateur satellite work, a licensed station and legal downlinks only.

1. Confirm modem registration and signal.

```bash
mmcli -L
mmcli -m 0 --enable
mmcli -m 0 --signal-get
```

2. Bind the field node's tunnel over the cellular interface.

```bash
ip route add 198.51.100.0/24 dev wwan0
systemd-run --unit=engagement-tunnel --property=After=network-online.target \
  wg-quick up ./engagement.conf
```

3. Health-check the tunnel on a schedule and fail closed on loss.

```bash
wg show engagement latest-handshakes
```

**Verification / failure test:** physically drop the primary uplink and confirm automatic failover, then confirm the cell-tower identity and IMEI are visible to the carrier and to your own endpoint telemetry.

---

## Capture-resilient authorized field node

**When to use:** an owner-approved drop device that must survive physical seizure.

**Preconditions:** device with encrypted storage, offline keys or a hardware token, no long-lived account sessions, and a signed owner approval for the site.

1. Store configuration and keys on removable or encrypted media; keep nothing in device-local plaintext.
2. Make the node derive its identity from the client-approved public key, not a serial number.
3. Make the outbound path the only trust anchor.

```bash
systemctl enable --now engagement-tunnel
journalctl -u engagement-tunnel -f
```

4. Auto-expire the enrollment.

```bash
# crontab: expire enrollment after the engagement window
0 4 * * * /usr/local/bin/enroll-expire --days 30
```

**Capture drill:** seize-simulate the node, confirm recovery requires the client-held secret and that no operator-identifying local state is recoverable.

```bash
sudo dd if=/dev/zero of=/dev/sdX bs=1M count=200 conv=fsync
```

**Verification / failure test:** run a discovery simulation — an observer watching the node's egress must not link it to the operator.

---

## Privacy-preserving communications

**When to use:** a channel must not expose participant identity to the network or provider, and you need reproducibility.

**Preconditions:** Signal CLI ≥ 0.11 (`signal-cli`) for account-free operation, SimpleX CLI with a `smp://` address, Briar app/CLI on the same or adjacent LAN, OnionShare ≥ 3.x for one-shot file transfer.

1. Signal, unregistered account (requires a number you control; number recycling is the main risk).

```bash
signal-cli -u +15550000000 register
signal-cli -u +15550000000 receive
```

2. SimpleX over SMP.

```bash
curl -L https://get.simplex.chat/ | sh
simplemq
```

3. OnionShare one-shot directory share.

```bash
onionshare --hidden-service -n 3 ./exfil_lab
```

4. Verify the transport actually used the expected onion/SMP path.

```bash
ss -tunap | grep -E '9050|5223'
```

**Verification / failure test:** capture on your own host and confirm plaintext content never leaves the endpoint, while metadata (timing, size, server) does — then document the residual metadata as the actual risk.

---

## Private digital payments

**When to use:** reducing the merchant's exposure of a card number, or minimizing point-of-sale data.

**Preconditions:** an issuer that supports virtual cards/tokenized wallets; for cash, lawful acceptance at the merchant and compliance with local limits.

1. Issue a single-use virtual card per merchant.

```bash
# issuer API call (illustrative shape)
curl -X POST https://api.issuer.example/v1/virtualcards \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"merchant":"lab-merchant","limit":25,"singleUse":true}'
```

2. Prefer tokenized wallet payloads so the PAN never reaches the merchant.

3. For cash: withdraw in the exact amount, avoid structured deposits.

```bash
# split only for owned lab testing of threshold alerts
```

4. Record which merchant, amount, and time each instrument touches — defenders can reconcile it.

**Verification / failure test:** have a lab merchant log the fields it receives; confirm card number absent, instrument identifier present.

---

## Cryptocurrency privacy

**When to use:** public-chain payment must not leak amount, receiver, or sender to chain analytics.

**Preconditions:** own node (`bitcoind` ≥ 25.x, `monerod` ≥ 0.18) or a non-custodial wallet; Tor reachable for node RPC; a full node you control rather than a shared public explorer.

1. Connect the wallet to your own node over Tor.

```bash
bitcoin-cli -proxy=127.0.0.1:9050 -rpcuser=rpc -rpcpassword="$RPCPW" getblockchaininfo
```

2. Use a fresh address per payment and coin control to avoid linking inputs.

```bash
bitcoin-cli -named send -outaddr="$ADDR" amount=0.01 \
  "{\"addr:$ADDR\":{\"amount\":0.02,\"subtractFeeFromAmount\":true}}"
```

3. PayJoin (BIP79) where the recipient supports it.

```bash
payjoin --send --amount 1000 --outaddr "$ADDR" --recipients "$RECIPIENT"
```

4. Lightning for low-value, high-frequency settlement.

```bash
lncli listchannels
lncli payinvoice --bolt11 "$INV" --amt 1000
```

5. Monero with separate wallet contexts and `--proxy` to hide your IP from the network.

```bash
monero-wallet-cli --proxy 127.0.0.1:9050 --wallet work
```

6. Zcash shielded pools, or Taler for unlinkable payments without a blockchain.

```bash
zcli listaccounts
gnunet-taler wallets list
```

**Verification / failure test:** replay the resulting transaction graph through your own analytics and confirm no linkage between two payments.

---

## Financial obfuscation — detection (defender side)

**When to use:** hunting laundering patterns in an incident or emulating them in a synthetic graph.

**Preconditions:** access to a chain analytics platform, an exchange KYC dataset (in a real case, via legal process), and a synthetic graph generator for labs.

1. Detect peel chains: one address sends small amounts to many children.

```bash
# address-level fan-out heuristic over exported transaction CSV
awk -F, '{print $3}' tx.csv | sort | uniq -c | sort -rn | head -20
```

2. Detect chain hopping: rapid hop count across exchanges within a short window.
3. Detect mixers: address receives from many unrelated inputs and forwards near the input total minus fee, in one transaction.
4. Detect nominee/off-ramp overlap: an exchange deposit address appears in a wallet cluster associated with a different KYC identity.
5. Detect mixer-adjacent reporting: multiple withdrawals near a mixer's known deposit addresses.

**Verification / failure test:** generate a synthetic graph with a known mixer chain and confirm the heuristic fires; then check the false-positive rate against normal custodial wallet clusters.

---

## Attribution, detection and countermeasures

**When to use:** you are the defender reconstructing an operator, or you are validating your own evasion against your own monitoring.

**Preconditions:** visibility into DNS, proxy, netflow, EDR, and (for a scoped case) legal process to reach provider records.

| Layer | Telemetry | Detection logic |
|---|---|---|
| Network | Netflow, proxy logs, DNS | Rare-egress clustering; many destinations through one short-lived exit |
| Endpoint | EDR, browser profile, USB/HID events | New browser profile + new install + new payment method |
| Web/CDN | TLS SNI vs. HTTP Host | SNI and Host belong to different providers |
| DNS | Authoritative queries | High-entropy subdomain queries to a single resolver; dead-drop TXT polling |
| Identity | Account recovery changes, SSO events | Multiple personas sharing a recovery address or device fingerprint |
| Financial | Chain analytics, exchange reports | Peel/hop/mixer heuristics; reconnection of off-chain and on-chain identity |

1. Establish a baseline for each asset.
2. Alert on the deviations above, not on the tool names — Tor, VPN, and CDN use are legal in many contexts.
3. Enrich alerts with join keys: source IP, TLS fingerprint, user-agent, account recovery address, payment instrument.
4. Test the analytic: replay a synthetic adversarial path through it.

**Verification / failure test:** an exercise report template should show which joins succeeded and which handles failed to link — an analytic that never joins anything is untested, not clean.

---

## Authorized adversary-emulation labs

**When to use:** validating a control before an engagement starts.

**Preconditions:** owned networks, synthetic identities, disposable infrastructure, documented scope.

1. Build the lab topology: operator workstation → owned relay → Tor/Tails client → your own target service.
2. Replay each technique family with instrumentation on both ends.
3. Record capture exposure per technique: what an observer at each hop could record.
4. Produce the exercise report: technique, observer artifacts, detection hook, control, residual risk.

| Technique family | Deployment guide | Verification test |
|---|---|---|
| All access-path families | Anonymous Internet Access Catalog | Per-technique detection + reproducible lab |
| All payment families | Anonymous Payment Catalog | Synthetic payment lab |
| Owner-approved field node | Capture-Resilient Field Nodes | Capture drill + discovery runbook |
| ORBs, relays, fronting, flux, dead drops | Offensive Infrastructure & Attribution Evasion | Owned emulation labs |
| Nearest-neighbor Wi-Fi, drops, cellular, satellite | Covert Physical & Wireless Access | Owned wireless-pivot lab |
| Cross-layer attribution | Attribution, Detection & Countermeasures | Exercise report template |
| Peel chains, mixers, hopping, nominees | Financial Obfuscation Tradecraft | Synthetic transaction graph |
| Identity/browser compartment | Threat Modeling & Identity Separation | Browser and OS tests |
| VPN, Tor, guest Wi-Fi, travel router, cellular | Network Privacy & Anonymous Connectivity | Network-path test |
| Split relays, OHTTP, namespaces, bridges, onions, I2P | Advanced Network Privacy Architectures | Tor/onion and route tests |
| Tails, Whonix, Qubes | Privacy Operating Systems | OS isolation test |
| Signal, SimpleX, Briar, OnionShare, encrypted files | Privacy-Preserving Comms & Sharing | Comms/file tests |
| Authorized red-team egress/drop nodes | Authorized Red-Team Infrastructure | Accountability drill |
| Cash, prepaid, virtual cards | Private Digital Payments | Payment privacy test |
| Bitcoin, PayJoin/CoinJoin, Lightning, Monero | Cryptocurrency Privacy | Payment privacy test |
| Silent Payments, Zcash, Taler, federated e-cash | Privacy-Preserving Payment Protocols | Payment privacy test |

---

## Operator fundamentals

**When to use:** before any operation starts, and whenever identity links appear in the join-key list.

1. Separate contexts before activity begins; retrofitting separation rarely undoes linked history.
2. Do not customize into uniqueness — standard configurations with larger anonymity sets beat bespoke fingerprints.
3. Protect the endpoint; network anonymity cannot save an unlocked, infected, or seized device.
4. Encrypt content and minimize metadata; end-to-end encryption hides content, not who, when, where, from which device.
5. Treat every provider as an observer: VPN, email, cloud, exchange, issuer, and alias forwarder each see a different slice.
6. Prefer verifiable claims — protocol documentation, reproducible software, public audits, retention policy, transparency reports.
7. Reassess periodically; services, laws, and defaults change.
8. Pick the smallest sustainable control set and apply it consistently.

| Need | Starting point | Does not solve |
|---|---|---|
| Hide browsing metadata from ISP/local net | Reputable VPN or Tor Browser | Accounts, cookies, fingerprint, endpoint compromise |
| Stronger web anonymity | Tor Browser; Tails for amnesia | Global correlation, personal disclosures, physical observation |
| Persistent compartmentalized work | Whonix or Qubes-Whonix | Host/hypervisor compromise, behavior linking |
| Fast authorized egress | Client jump host or engagement VPS/VPN | Provider/customer attribution, scope obligations |
| Reduce merchant card exposure | Issuer virtual card / tokenized wallet | Issuer knowledge, shipping, device data |
| Minimize point-of-sale data | Lawfully obtained cash | CCTV, receipts, withdrawal trail, limits |
| Public-chain privacy | Own node, fresh addresses, coin control, Tor, PayJoin | Exchange KYC, counterparty records, chain analysis |
| Default chain confidentiality | Monero with separate wallet contexts | Off-ramp records, endpoint compromise, shipping data |
