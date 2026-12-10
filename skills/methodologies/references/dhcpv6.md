# DHCPv6 Operational Field Playbook

Target protocol: DHCPv6 (RFC 8415, plus RFC 9915 updates). All techniques require Layer 2 adjacency with the victim segment unless stated otherwise — DHCPv6 is link-local and does not route.

## Preconditions and Environment Baseline

| Requirement | Detail |
|---|---|
| L2 position | Must share the broadcast domain with the victim; DHCPv6 multicast does not cross routers. Verify with `ip -6 addr` showing a link-local (`fe80::/10`) address on the interface. |
| Client port | UDP 546 (clients) |
| Server / relay port | UDP 547 (servers, relay agents) |
| Multicast targets | `ff02::1:2` = All_DHCP_Relay_Agents_and_Servers (on-link); `ff05::1:3` = All_DHCP_Servers (site-scoped, relay use) |
| IPv6 enabled on attacker host | `sysctl -w net.ipv6.conf.all.disable_ipv6=0` if disabled |
| THC-IPv6 toolkit | Kali Linux package `thc-ipv6`; provides `atk6-dump_dhcp6`, `atk6-fake_dhcps6`, `atk6-flood_dhcpc6`. Not present on stock targets — install or build before engagement. |
| mitm6 | `dirkjanm/mitm6` (Python) for DNS takeover via WPAD; requires `ntlmrelayx` (Impacket) for credential relaying. |

Confirm interface and link-local presence before any tool run:

```
ip -6 addr show dev eth0
ip -6 route show dev eth0
```

## DHCPv6 Message Type Map

| DHCPv6 type | Number | DHCPv4 equivalent |
|---|---|---|
| Solicit | 1 | DHCPDISCOVER |
| Advertise | 2 | DHCPOFFER |
| Request | 3 | DHCPREQUEST |
| Confirm | 4 | none |
| Renew | 5 | DHCPREQUEST |
| Rebind | 6 | DHCPREQUEST |
| Reply | 7 | DHCPACK / DHCPNAK |
| Release | 8 | DHCPRELEASE |
| Decline | 9 | DHCPDECLINE |
| Reconfigure | 10 | DHCPFORCERENEW |
| Information-Request | 11 | DHCPINFORM |
| Relay-Forw | 12 | none |
| Relay-Reply | 13 | none |

Operational roles:

- **Solicit (1)** — client broadcasts to discover servers.
- **Advertise (2)** — server announces availability in response.
- **Request (3)** — client asks the chosen server for addresses or delegated prefixes.
- **Confirm (4)** — client verifies its addresses are still valid on the current link.
- **Renew (5)** — client asks the original server to extend leases or update config.
- **Rebind (6)** — client asks any server to extend leases when Renew goes unanswered.
- **Reply (7)** — server answers config exchanges; also acknowledges Release/Decline.
- **Release (8)** — client relinquishes leases.
- **Decline (9)** — client reports an assigned address is already in use.
- **Reconfigure (10)** — server directs a client to start a config transaction.
- **Information-Request (11)** — client requests config without requesting leases.
- **Relay-Forw (12)** — relay forwards client/relay messages toward servers.
- **Relay-Reply (13)** — server returns a client reply through a relay.

## Recon: Enumerate DHCPv6 Servers and Client Configuration

**When to use:** First action on any IPv6 segment. Identifies server addresses, DUIDs, offered DNS/NTP, and IA_NA/IA_PD delegation — needed to decide rogue-server vs. takeover vs. exhaustion.

1. Capture DHCPv6 traffic on the interface. Requires the interface to see the traffic (same L2 segment; add `-p` promiscuous mode if needed):

```
# Basic DHCPv6 traffic capture
sudo tcpdump -vvv -i 'udp port 546 or udp port 547'
```

2. Dump reachable servers and their setup with THC-IPv6:

```
# THC-IPv6: dump available servers and their setup
sudo atk6-dump_dhcp6
```

3. Read the capture for these fields:
   - `OPTION_CLIENTID` / `OPTION_SERVERID` — DUIDs. A server DUID is a stable fingerprint for identifying the same DHCPv6 server across addresses; a client DUID correlates one host across address changes.
   - `IA_NA` — non-temporary address assignments.
   - `IA_PD` — delegated prefixes (typically /56, /60, /64 handed to downstream routers).
   - Advertised DNS servers, domain search lists, and NT servers — these become rogue-server hijack targets.

4. Optional wide capture for roaming targets (adds a monitor-mode interface argument):

```
sudo tcpdump -vvv -i wlan0 -p 'udp port 546 or udp port 547'
```

## Rogue DHCPv6 Server — Address and DNS Hijack

**When to use:** Attacker and victim share a link and the victim's DHCPv6 client accepts leases from the rogue server. Goal: hand out an attacker-controlled address and/or DNS server to redirect traffic and harvest credentials. Impact depends on whether the OS auto-accepts unsolicited leases — Windows and Linux generally do.

**Preconditions:** L2 adjacency with victim; THC-IPv6 installed; attacker host able to answer on UDP 547; victim link must have IPv6 enabled.

1. Start the rogue server on the interface connected to the victim segment:

```
# THC-IPv6: rogue DHCPv6 server advertising address + DNS
sudo atk6-fake_dhcps6
```

2. Confirm the server is live by listening for the client's Solicit:

```
sudo tcpdump -vvv -i eth0 'udp port 546 or udp port 547'
```

3. Verify the effect from the victim side — a new address from the rogue range, and the attacker's DNS in the client resolver configuration.

4. Post-hijack checks:
   - Confirm the victim's DNS now points at the attacker and name resolution is intercepted.
   - For credential capture on Windows, pair with a WPAD/NTLM relay (see next technique) rather than relying on DNS alone.
   - Restore service: stop the rogue server and let the client Renew/Rebind back to the legitimate server, or force `ip -6 addr` cleanup on the victim if you have access.

**Caveat:** A rogue server only wins if the client prefers it. If the legitimate server is on-link and answers faster, or the client has static configuration, the hijack fails — fall back to DNS takeover.

## DNS Takeover via WPAD and NTLM Relaying

**When to use:** The rogue DHCPv6 server cannot win the lease race, but you can still control name resolution by supplying a DNS server that returns a WPAD file pointing at your relay. Best on IPv6-enabled Windows domains where NTLM authentication is enforced.

**Preconditions:** `mitm6` and `ntlmrelayx` available; victim segment traffic observable; DNS queries from the victim must reach the attacker DNS server; relay requires a listening SMB service and a domain environment that permits NTLM.

1. Start `mitm6` on the attacker interface so it answers/redirects DNS for the segment:

```
sudo mitm6 -d eth0
```

2. In a second shell, serve a WPAD file that points at the attacker's IP:

```
sudo ntlmrelayx -w file:///tmp/wpad
```

3. In the WPAD file, point the proxy at the attacker's relay host and set the victim's DNS to the attacker (delivered via the rogue DHCPv6 server above, or via DNS redirection).

4. Trigger the victim to fetch WPAD — Internet Explorer/legacy clients request `wpad`/`wpad.dat` automatically; Windows requests it for WebClient service. Confirm the request in the capture:

```
sudo tcpdump -vvv -i eth0 'port 53 or udp port 546 or udp port 547'
```

5. Capture relayed authentication from `ntlmrelayx` output; use the hash for further credentialed access.

## Pool Exhaustion / DHCPv6 Starvation

**When to use:** Denial of service against the legitimate DHCPv6 server — deplete its address pool so new clients cannot lease. Effective when IA_NA pools are small or the server has no rate limiting.

**Preconditions:** L2 adjacency; THC-IPv6 installed; the server must accept Rapid Commit/Request transactions from an arbitrary client.

1. Confirm the target server's pool behavior and address range from the earlier capture (IA_NA prefix and lease count).

2. Launch the flooder:

```
# THC-IPv6: exhaust the server's address pool
sudo atk6-flood_dhcpc6
```

3. Validate impact from a third host on the segment: a new Solicit should go unanswered, or the client should receive an address but fail to route.

4. Recovery: the flood stops as soon as leases expire, or when the server is restarted. No server-side state change persists beyond lease expiry.

## Reconfigure Message Attack — Preconditions and Limits

**When to use:** Only if you can prove the target client honors unsolicited server-initiated config updates. Otherwise treat as unavailable.

**Preconditions and limits:**
- The client must signal willingness via `OPTION_RECONF_ACCEPT` (i.e. it advertised willingness in its Solicit/Request).
- The Reconfigure message must otherwise satisfy the protocol's validity checks.
- Clients reject unsolicited Reconfigure by default.

**Actions:**
1. Check whether any client on the segment sent `OPTION_RECONF_ACCEPT`:

```
sudo tcpdump -vvv -i eth0 'udp port 546 or udp port 547'
```

2. Only if `OPTION_RECONF_ACCEPT` appears and the client is known to act on Reconfigure, craft a Reconfigure message with the target's DUID (`OPTION_SERVERID`) and deliver it to `ff02::1:2` / the client address on UDP 547.

3. Verify the client re-requests configuration (a new Solicit/Information-Request follows).

4. If `OPTION_RECONF_ACCEPT` is absent, do not attempt — the client will ignore the message.

## DUID Correlation Across Hosts

**When to use:** Attributing DHCPv6 leases to stable identities for scoping (which host rotates addresses, which server issues leases, inventory of managed devices).

**Preconditions:** Captured DHCPv6 exchange, or read access to the client's DHCPv6 client state file on a system you own.

1. Extract `OPTION_CLIENTID` and `OPTION_SERVERID` from captured Solicit/Request packets:

```
sudo tcpdump -vvv -s 0 -i eth0 'udp port 546 or udp port 547' -w dhcpv6.pcap
```

2. Group packets by DUID to build the client→server→address mapping; a client DUID that persists across different IA_NA addresses is one host.

3. On a compromised host, dump the local DUID and lease state:

```
ip -6 addr show dev eth0
cat /var/lib/dhclient/*.leases 2>/dev/null
cat /var/lib/NetworkManager/*.lease 2>/dev/null
```

4. Use the mapping to size the pool-exhaustion target precisely and to confirm which clients are still using the legitimate server.
