# Authorized Adversary-Emulation Labs — Operator Field Playbook

## Preconditions & Safety Gate

**When to use:** Before running any lab below, confirm written authorization names every host, SSID, container name, domain and account you will touch.

| Gate | Requirement |
|---|---|
| Scope | Dedicated Linux lab host; no route to third-party assets; no production credentials |
| Docker | Docker Engine with `docker network create/connect/inspect` available; container names unique per run |
| Naming | Fixed prefixes (`ht-orb-*`, `ht-front-*`, `ht-flux-*`, `ht-ddr-*`) so teardown is explicit |
| Radio | Two APs you own, isolated channels/SSIDs `HT-NEIGHBOR` / `HT-TARGET`, survey confirms no signal escape |
| Data | Only synthetic assets, synthetic transaction graphs, RFC 5737 documentation IPs |
| Teardown | Every lab ends with a verified `docker ps -a` / `docker network ls` / `ip link` clean state |

Stop immediately if any command would contact a public CDN, a third-party resolver, a neighbor's AP, or a real exchange.

---

## Lab 1 — Owned ORB / Multi-Hop Redirector Chain

**When to use:** To prove that per-hop logs attribute traffic to the adjacent relay while only the exit sees the true "client", i.e. emulate T1090.003 / T1584 structure with no compromised device.

**Preconditions:** Docker Engine; names `ht-orb-entry`, `ht-orb-transit`, `ht-orb-target` unused; `alpine/socat`, `nginx:alpine`, `curlimages/curl` pullable.

1. Create the three isolated bridges and the exit service.

```
docker network create ht-orb-entry
docker network create ht-orb-transit
docker network create ht-orb-target

docker run -d --name ht-orb-target --network ht-orb-target nginx:alpine
```

2. Add relay 2 (transit → target) and dual-home it.

```
docker run -d --name ht-orb-r2 --network ht-orb-transit \
alpine/socat -d -d TCP-LISTEN:8080,fork,reuseaddr TCP:ht-orb-target:80
docker network connect ht-orb-target ht-orb-r2
```

3. Add relay 1 (entry → transit) and dual-home it.

```
docker run -d --name ht-orb-r1 --network ht-orb-entry \
alpine/socat -d -d TCP-LISTEN:8080,fork,reuseaddr TCP:ht-orb-r2:8080
docker network connect ht-orb-transit ht-orb-r1
```

4. Send one request through the chain.

```
docker run --rm --network ht-orb-entry curlimages/curl:latest \
-sS http://ht-orb-r1:8080/ >/dev/null
```

5. Read the visibility boundaries.

```
docker logs ht-orb-target
docker logs ht-orb-r1
docker logs ht-orb-r2
docker inspect -f '{{range .NetworkSettings.Networks}}{{.NetworkID}} {{.IPAddress}}{{println}}{{end}}' \
ht-orb-r1 ht-orb-r2 ht-orb-target
```

6. Assert: nginx logs the `ht-orb-r2` address on `ht-orb-target`, never the one-shot client; each relay log shows only its own adjacent peer; `docker inspect` on the control plane reconstructs the full path (analogue of provider/controller evidence).

7. Detection experiments (run in order, record each outcome):
   - Repeat the request every 60 s for ≥1 h; graph inter-arrival time and response bytes.
   - Recreate relay 2 under a new name/address keeping cadence and application request; confirm an IP-only rule breaks while behavioural correlation still links the hops.
   - `tcpdump -i br-<id> -w /tmp/hopN.pcap` on the three bridges; align timestamps across captures.
   - `docker stop ht-orb-r2`; confirm no direct entry→target fallback path exists.

8. Teardown.

```
docker rm -f ht-orb-r1 ht-orb-r2 ht-orb-target
docker network rm ht-orb-entry ht-orb-transit ht-orb-target
```

---

## Lab 2 — SNI/Host Mismatch and Redirector Logging

**When to use:** To reproduce the routing primitive of domain fronting (T1090.004) on a private edge you control and to determine which sensor can see the mismatch. No public CDN is contacted.

**Preconditions:** `openssl`; Docker; names `ht-front-edge`, `ht-front-target` unused; `nginx:alpine` for both containers.

1. Generate a throwaway leaf cert and key.

```
ht_front_dir="$(mktemp -d)"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
-subj '/CN=front.lab' \
-keyout "$ht_front_dir/key.pem" -out "$ht_front_dir/cert.pem"
```

2. Write the edge vhost with a combined log format carrying both values.

```
cat >"$ht_front_dir/default.conf" <<'EOF'
log_format front '$time_iso8601 sni=$ssl_server_name host=$host status=$status';
server {
  listen 8443 ssl;
  ssl_certificate     /etc/nginx/certs/cert.pem;
  ssl_certificate_key /etc/nginx/certs/key.pem;
  access_log /var/log/nginx/front.log front;
  server_name front.lab;
  location / {
    proxy_pass http://ht-front-target:80;
    proxy_set_header Host origin.lab;
  }
}
EOF
```

3. Stand up origin and edge.

```
docker network create ht-front-net
docker run -d --name ht-front-target --network ht-front-net nginx:alpine
docker run -d --name ht-front-edge --network ht-front-net \
  -v "$ht_front_dir/default.conf":/etc/nginx/conf.d/default.conf:ro \
  -v "$ht_front_dir/cert.pem":/etc/nginx/certs/cert.pem:ro \
  -v "$ht_front_dir/key.pem":/etc/nginx/certs/key.pem:ro \
  -p 127.0.0.1:8443:8443 nginx:alpine
```

4. Send the mismatched request (SNI = front.lab, Host = origin.lab) and a control request, then read the log.

```
curl -k --resolve front.lab:8443:127.0.0.1 https://front.lab:8443/
docker exec ht-front-edge cat /var/log/nginx/front.log
```

5. Assert: log lines carry `sni=front.lab host=origin.lab`. A client→edge capture exposes SNI unless ECH is negotiated; the HTTP Host header is encrypted on that link, so only the terminating edge sees both.

6. Policy check: add a rule rejecting `sni != host` and confirm the request above is refused while a matching SNI/Host pair passes.

7. Detection assertion: alert on `sni != host` only after normalising ports and case and excluding known reverse-proxy/CDN exceptions; attach process and tenant/origin context before assigning severity.

8. Teardown.

```
docker rm -f ht-front-edge ht-front-target
docker network rm ht-front-net
rm -rf -- "$ht_front_dir"
```

---

## Lab 3 — Fast-Flux DNS Telemetry

**When to use:** To build a safe low-TTL/multi-address DNS dataset and validate a fast-flux analytic (T1568.001) without touching real infrastructure.

**Preconditions:** Docker; `coredns/coredns` image; `ht-flux-dns` name unused. Answers use RFC 5737 documentation space (192.0.2.0/24, 198.51.100.0/24) — non-routable by design.

1. Write the Corefile and zone file.

```
ht_dns_dir="$(mktemp -d)"
cat >"$ht_dns_dir/Corefile" <<'EOF'
db.lab:53 {
    file /zones/db.lab
    ttl 5
}
EOF
cat >"$ht_dns_dir/zones/db.lab" <<'EOF'
$ORIGIN db.lab.
@       IN SOA   ns1.db.lab. admin.db.lab. (1 3600 600 86400 5)
@       IN NS    ns1.db.lab.
ns1     IN A     127.0.0.1
flux    IN A     192.0.2.10
flux    IN A     192.0.2.11
flux    IN A     198.51.100.10
www     IN A     192.0.2.20
www     IN A     198.51.100.20
EOF
```

2. Run the authoritative server.

```
docker run -d --name ht-flux-dns --network host \
  -v "$ht_dns_dir/Corefile":/etc/coredns/Corefile:ro \
  -v "$ht_dns_dir/zones":/zones:ro coredns/coredns
```

3. Query and confirm shape: three documentation IPs per answer, TTL = 5 s.

```
dig @127.0.0.1 -p 53 flux.db.lab +noall +answer
```

4. Create epochs: change the zone serial and the address set, then `docker restart ht-flux-dns`; repeat to simulate rotation over time.

5. Analytic validation (per 5-minute window):

| Dimension | Field |
|---|---|
| TTL | median(TTL) |
| Breadth | distinct answers per name |
| Spread | distinct synthetic ASN / geography labels |
| Churn | answers added/removed between windows |

6. Decision rule: require ≥2 suspicious dimensions **plus** a correlated process or follow-on event. Run the identical analytic against a known CDN sample to measure the false-positive rate.

7. Teardown.

```
docker rm -f ht-flux-dns
rm -rf -- "$ht_dns_dir"
```

---

## Lab 4 — Nearest-Neighbour Wireless Pivot

**When to use:** To reproduce the APT28 boundary mismatch (Volexity "Nearest Neighbor Attack") with two owned "organisations" and to test whether joined telemetry exposes a single pivot bridging both radio domains.

**Preconditions:** Two APs you own (isolated channels/SSIDs `HT-NEIGHBOR`, `HT-TARGET`); one target service reachable **only** from `HT-TARGET`; one dual-radio Linux pivot able to associate to both; one remote-control workstation behind `HT-NEIGHBOR`; RADIUS/NAC or AP association logs, DHCP logs, pivot audit/process logs; `hostapd`, `wpa_supplicant` and `iproute2` on the pivot.

**Note:** Wi-Fi command syntax varies by driver/chipset. Bind this lab to verifiable *roles and evidence* (association, RADIUS event, DHCP lease, source address) rather than one universal `hostapd` invocation.

1. Isolate and verify containment.

```
iw dev
iw dev wlan0 scan | grep -E 'SSID|BSSID'
```

   Confirm with a site survey that neither `HT-NEIGHBOR` nor `HT-TARGET` is receivable outside the authorised area.

2. Configure `HT-TARGET` with an exercise identity and **deliberately omit** device-certificate / posture validation for run 1. Record this as the condition under test.

3. Associate the pivot: interface 1 → `HT-NEIGHBOR`, interface 2 → `HT-TARGET`. Do **not** bridge; permit only the target service port through the host firewall.

```
# pivot (interfaces named per your hardware)
wpa_supplicant -B -i wlan0 -c /etc/wpa_supplicant/ht-neighbor.conf
wpa_supplicant -B -i wlan1 -c /etc/wpa_supplicant/ht-target.conf
ip addr show wlan0; ip addr show wlan1
```

   Firewall rule set (only the target service may cross):

```
nft add table inet htlab
nft 'add chain inet htlab forward { type filter hook forward priority 0; policy drop; }'
nft add rule inet htlab forward iifname "wlan0" oifname "wlan1" tcp dport 8443 accept
nft add rule inet htlab forward iifname "wlan1" oifname "wlan0" ct state established,related accept
```

4. From the workstation, open an authenticated tunnel to the pivot and request the target service through it (SSH `ProxyJump`/`-D` dynamic forward or an equivalent owned tunnel).

```
ssh -N -D 127.0.0.1:1080 user@pivot
curl -k --proxy socks5h://127.0.0.1:1080 https://ht-target-service:8443/
```

5. Record evidence:

| Evidence | Source |
|---|---|
| Pivot process / interface creation | pivot audit + process log |
| Both AP associations | AP or RADIUS logs |
| Target admission event | RADIUS on `HT-TARGET` |
| Address assignment | DHCP lease |
| Source address seen by target | target service access log |

6. Ask the detection team to reconstruct the chain **without** the controller map; note whether the pivot is identifiable from telemetry alone.

7. Retest: enable EAP-TLS / managed-device posture on `HT-TARGET`, remove the pivot's approved target certificate, repeat step 4. Access must fail at admission.

8. Retest with a first-seen randomised MAC; confirm the certificate/device decision still governs access and that no rule treats the MAC alone as identity.

9. Success criteria: target initially sees a local Wi-Fi client rather than the workstation; joined telemetry identifies one pivot with simultaneous neighbour-control and target-radio paths; certificate-backed admission blocks run 2; no packet leaves the isolated lab.

10. Teardown: remove the pivot's AP credentials, delete `wpa_supplicant` profiles, flush `nft` table, restore `HT-TARGET` posture policy.

---

## Lab 5 — Dead-Drop Resolver Sequence

**When to use:** To validate a detection that joins "process reads a plausible object → decodes a pointer → contacts a second service within seconds" (T1102.001).

**Preconditions:** Docker; `ht-ddr-net`/`ht-ddr-c2`/`ht-ddr-web` unused; `nginx:alpine`, `python:3-alpine` pullable.

1. Create the network and the second service (the "C2" endpoint).

```
docker network create ht-ddr-net
docker run -d --name ht-ddr-c2 --network ht-ddr-net nginx:alpine
```

2. Publish the drop object containing the base64 pointer.

```
docker run -d --name ht-ddr-web --network ht-ddr-net python:3-alpine \
sh -c 'mkdir -p /srv && printf aHR0cDovL2h0LWRkci1jMjo4MC8= > /srv/profile.txt && python -m http.server 8000 -d /srv'
```

3. Run the reader/decoder/connector.

```
docker run --rm --name ht-ddr-client --network ht-ddr-net python:3-alpine \
python -c 'import base64,urllib.request; p=urllib.request.urlopen("http://ht-ddr-web:8000/profile.txt").read(); u=base64.b64decode(p).decode(); print(urllib.request.urlopen(u).status)'
```

4. Confirm both halves were logged.

```
docker logs ht-ddr-web
docker logs ht-ddr-c2
```

5. Detection assertion: the encoded payload decodes to `http://ht-ddr-c2:80/`. A working rule joins the same short-lived process/container that fetched `/profile.txt`, decoded its content, and contacted `ht-ddr-c2` within seconds. Hash and preserve the object response as evidence.

6. Teardown.

```
docker rm -f ht-ddr-web ht-ddr-c2
docker network rm ht-ddr-net
```

---

## Lab 6 — Synthetic Peel-Chain and Bridge Graph

**When to use:** To practise value tracing across a synthetic transaction graph (peel chain + a bridge node) without any real exchange, account or service.

**Preconditions:** `python3` with stdlib only; a scratch directory.

1. Create the edge list.

```
ht_graph_dir="$(mktemp -d)"
cat >"$ht_graph_dir/edges.csv" <<'EOF'
source,destination,amount,label
addr_A,addr_B,10.00,peel
addr_B,addr_C,9.60,peel
addr_C,addr_D,9.20,peel
addr_D,addr_E,8.80,peel
addr_X,addr_C,12.50,bridge
addr_E,addr_Y,8.50,cashout
EOF
```

2. Write the tracer and run it.

```
cat >"$ht_graph_dir/trace.py" <<'PY'
import csv, sys
from collections import defaultdict

edges = []
with open(sys.argv[1], newline="") as fh:
    for e in csv.DictReader(fh):
        edges.append({
            "source": e["source"],
            "destination": e["destination"],
            "amount": float(e["amount"]),
            "label": e["label"],
        })

out = defaultdict(list)
for e in edges:
    out[e["source"]].append(e)

frontier = ["addr_A"]
seen = set()
while frontier:
    node = frontier.pop(0)
    if node in seen:
        continue
    seen.add(node)
    for e in out[node]:
        print(f'{e["source"]} -> {e["destination"]} {e["amount"]:.2f} [{e["label"]}]')
        frontier.append(e["destination"])

chain = [e for e in edges if e["label"] == "peel"]
if chain:
    start = chain[0]["amount"]
    end = chain[-1]["amount"]
    print(f"peel_chain_value={start:.2f} residual={end:.2f} fee_delta={start - end:.2f}")
PY
python3 "$ht_graph_dir/trace.py" "$ht_graph_dir/edges.csv"
```

3. Analyst assertions: identify the peel/change pattern (monotonic decay in amounts); treat the `bridge` link as a **separately supported inference** (it enters the chain from an unrelated source, so it is not a peel step); compute the fee/value difference; mark the exchange endpoint as an off-chain evidence request.

4. Sensitivity drill: change one amount or timestamp, re-run, and document in the report how the confidence in each inference changes.

5. Teardown.

```
rm -rf -- "$ht_graph_dir"
```

---

## Lab 7 — Passive Traffic-Signalling Sensor

**When to use:** To emulate the network signature of a passive, magic-value-activated implant (T1205) — no shell, no persistence, no remote access — and to verify that a network sensor sees the trigger even though the host control does not fire.

**Preconditions:** `python3` on the lab host with `CAP_NET_RAW` (run as root or with the capability set); loopback capture permitted; no other listener on the same port.

1. Write the passive listener (loopback only, event log only).

```
ht_signal_dir="$(mktemp -d)"
cat >"$ht_signal_dir/listener.py" <<'PY'
import socket, sys

MAGIC = b"HT-SIGNAL-OK"
LOG = sys.argv[1] if len(sys.argv) > 1 else "events.log"

s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.ntohs(3))
s.bind(("lo", 0))

def payloads():
    while True:
        pkt = s.recv(65535)
        eth = pkt[14:]
        if len(eth) < 20 or eth[0] >> 4 != 4:
            continue
        ihl = (eth[0] & 0x0F) * 4
        if eth[9] != 6:
            continue
        tcp = eth[ihl:]
        data_off = (tcp[12] >> 4) * 4
        payload = tcp[data_off:]
        if payload:
            yield payload

with open(LOG, "a", buffering=1) as fh:
    for p in payloads():
        if MAGIC in p:
            fh.write(f"MAGIC token observed: {MAGIC.decode()}\n")
PY
```

2. Start it.

```
python3 "$ht_signal_dir/listener.py" "$ht_signal_dir/events.log" &
ht_signal_pid=$!
sleep 1
```

3. Generate benign traffic — no event must be written.

```
python3 -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:9/")' 2>/dev/null; \
curl -s http://127.0.0.1:9/ >/dev/null 2>&1; \
cat "$ht_signal_dir/events.log"
```

4. Generate the trigger — exactly one event must be written.

```
curl -s "http://127.0.0.1:9/HT-SIGNAL-OK" >/dev/null 2>&1; \
cat "$ht_signal_dir/events.log"
```

5. Capture loopback traffic during the run and confirm a network sensor observes both datagrams even though no application-layer side effect occurred.

```
tcpdump -i lo -w /tmp/ht-signal.pcap -s 0
```

6. Evaluate host controls: does an EDR/audit policy flag the long-running raw packet listener or the capture filter?

```
ss -lnp | grep -i python
```

7. Safety note: real passive implants (e.g. the RedPenguin class) inspected router traffic and exposed dangerous functionality. This lab deliberately implements neither inspection of third-party traffic nor any remote capability — keep it loopback-only and inert.

8. Teardown.

```
kill "$ht_signal_pid"
rm -rf -- "$ht_signal_dir"
```

---

## Exercise Report Template

**When to use:** After each lab, file one report; an exercise is incomplete until the detection is re-run post-mitigation and every resource is removed.

| Section | Content |
|---|---|
| Authorization | Signed scope: systems, radio environments, accounts, time window |
| Isolation | Evidence that no traffic left the lab (survey, routing, firewall) |
| Hypothesis | Attack narrative + ATT&CK technique ID |
| Topology | Diagram + observer table (who can see what) |
| Timeline | Exact start/end time (UTC) + configuration hashes of all artefacts |
| Expected events | Per sensor: expected log field or signature |
| Observed events | Actual events, retention gaps, blind spots |
| Analytic | Logic, thresholds, and a known-good sample with false-positive rate |
| Reconstruction | Did the target team rebuild the path from telemetry alone? |
| Mitigation retest | Detection re-run after control change, with result |
| Teardown | `docker ps -a`, `docker network ls`, `ip link` output proving removal |

**Technique index**

| Lab | ATT&CK |
|---|---|
| 1 | T1090.003 Multi-hop Proxy, T1584.003 Virtual Private Server / compromised infrastructure |
| 2 | T1090.004 Domain Fronting |
| 3 | T1568.001 Fast Flux DNS |
| 4 | Nearest Neighbor Attack (APT28 boundary mismatch) |
| 5 | T1102.001 Dead Drop Resolver |
| 6 | Financial chain tracing (off-chain evidence request) |
| 7 | T1205 Traffic Signaling |
