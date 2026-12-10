# Wireshark Field Playbook

## Capture triage and protocol inventory

**When to use:** Opening any unknown pcap to establish what protocols, hosts, and conversations exist before touching payloads.

**Actions**

1. Load the capture: `File > Open` a `.pcap`/`.pcapng`, or headless: `tshark -r capture.pcapng`.
2. Open `Analyze > Expert Information` for anomalies, malformed frames, retransmissions, and protocol errors.
3. Open `Statistics > Resolved Addresses` for port→protocol mapping, MAC→manufacturer (OUI), and IP→name resolution.
4. Open `Statistics > Protocol Hierarchy` for the protocol mix and byte counts per protocol.
5. Open `Statistics > Conversations` for per-pair packet/byte summaries; sort by bytes to find bulk transfers.
6. Open `Statistics > Endpoints` for per-IP traffic totals; sort by bytes to find exfiltration candidates.
7. Open `Statistics > DNS` for requested names, response codes, and query sources.
8. Open `Statistics > I/O Graph` to spot bursts, periodic beacons, and off-hours transfers.

```bash
# Headless equivalents
tshark -r capture.pcapng -q -z io,phs          # protocol hierarchy
tshark -r capture.pcapng -q -z conv,tcp         # TCP conversations
tshark -r capture.pcapng -q -z endpoints,ip     # IP endpoints
tshark -r capture.pcapng -q -z dns,tree         # DNS tree
```

## Display filter triage set

**When to use:** Narrowing a large capture down to the sessions that matter before following streams.

**Preconditions:** Wireshark 4.x filter names. Use `tls.*` — the legacy `ssl.*` filter prefix was removed.

**Actions**

1. Build the filter incrementally; apply with the expression bar under the packet list.
2. For anything non-standard, look up the exact field name in the Wireshark Display Filter Reference (`https://www.wireshark.org/docs/dfref/`).

| Goal | Filter |
|---|---|
| HTTP requests + TLS ClientHello (initial HTTPS) | `(http.request or tls.handshake.type == 1) and !(udp.port eq 1900)` |
| Above + TCP SYN (find connection starts) | `(http.request or tls.handshake.type == 1 or tcp.flags eq 0x0002) and !(udp.port eq 1900)` |
| Above + DNS requests | `(http.request or tls.handshake.type == 1 or tcp.flags eq 0x0002 or dns) and !(udp.port eq 1900)` |
| Pivot on SNI from ClientHello | `tls.handshake.extensions_server_name contains "example.com"` |
| Split HTTPS vs HTTP/2 vs HTTP/3 by ALPN | `tls.handshake.extensions_alpn_str == "h2" or tls.handshake.extensions_alpn_str == "h3"` |
| Modern UDP/443 traffic missed by TCP review | `quic or http3` |

## Column-based triage and domain identification

**When to use:** The capture is mostly encrypted and you need a fast inventory of hosts, protocols, and client fingerprints.

**Preconditions:** Wireshark 4.2+ for `tls.handshake.ja4`. `tls.handshake.ja3` exists in earlier 4.x.

**Actions**

1. Add a column showing the HTTP `Host` header.
2. Add a column showing the server name from the initiating HTTPS connection (`tls.handshake.type == 1`).
3. Add columns for `tls.handshake.extensions_server_name`, `tls.handshake.extensions_alpn_str`, `tls.handshake.ja3`, `tls.handshake.ja4` — these cluster sessions by hostname, ALPN (`http/1.1`, `h2`, `h3`), and client fingerprint without decrypting.
4. For decrypted HTTP/2 and HTTP/3, add `http2.header.value` or `http3.headers.header.value` and pivot on paths and authorities.
5. Headless equivalent:

```bash
tshark -r capture.pcapng -Y "tls.handshake.type == 1" -T fields \
-e frame.number -e ip.src -e ip.dst \
-e tls.handshake.extensions_server_name \
-e tls.handshake.extensions_alpn_str \
-e tls.handshake.ja3 -e tls.handshake.ja4
```

## Searching inside packet content

**When to use:** Locating a string, token, or keyword anywhere in the raw payload of the loaded sessions.

**Actions**

1. Press `Ctrl+f` in Wireshark to open the packet content search.
2. Use `Ctrl+Shift+F` for the wider Find panel (hex/strings, regex options).
3. To surface a new field as a column, right-click the column header row → `Column Preferences` → `Edit Column`.

## Following multiplexed streams

**When to use:** A single TCP connection carries many HTTP/2 requests, or a QUIC connection carries many streams, and you need one request rather than the whole conversation.

**Preconditions:** Wireshark with HTTP/2 and QU dissector support. For HTTP/2/3 content, matching TLS session keys (see TLS decryption section).

**Actions**

1. Identify the target stream: for HTTP/2 read the stream ID; for QUIC read the connection number and stream ID.
2. Follow only that substream instead of the five-tuple conversation.
3. In Wireshark, use `Follow > HTTP/2 Stream` / `Follow > QUIC Stream`; the dialogs expose connection and substream selectors.
4. Headless equivalent for HTTP/2 (stream ID 1 on TCP stream 0):

```bash
tshark -r capture.pcapng -o tls.keylog_file:keys.log \
-Y 'http2.headers.authority || http3.headers.authority' -T fields \
-e tcp.stream -e http2.streamid -e quic.connection.number \
-e quic.stream.stream_id -e http2.headers.authority \
-e http3.headers.authority

tshark -r capture.pcapng -o tls.keylog_file:keys.log \
-q -z 'follow,http2,utf-8,0,1'
```

5. For QUIC, use the follow syntax `follow,quic,utf-8,<connection-number>,<stream-id>`.

## Encrypted ClientHello (ECH)

**When to use:** Building a domain inventory from SNI, and you need to know whether the SNI is the real origin.

**Preconditions:** Wireshark 4.2+ for `tls.ech.*` fields. RFC 9849 defines ECH.

**Actions**

1. Do not treat the outer SNI as the requested site: ECH puts a public cover name in the visible SNI while encrypting the inner name.
2. Do not treat the ECH extension alone as proof ECH succeeded — clients may send a GREASE ECH extension.
3. Find outer ECH offers and record the SNI as a *cover candidate* only.
4. If you have matching client session keys, read the decrypted HTTP authority/Host instead of inferring the origin.
5. Without keys, use other captured origin evidence such as plaintext DNS — never equate outer SNI with the hidden name.

```bash
tshark -r capture.pcapng \
-Y 'tls.handshake.type == 1 && tls.ech.client_hello_type == 0' \
-T fields -e frame.number -e ip.dst \
-e tls.handshake.extensions_server_name -e tls.ech.config_id

tshark -r capture.pcapng -o tls.keylog_file:keys.log \
-Y 'http.host || http2.headers.authority || http3.headers.authority' \
-T fields -e ip.dst -e http.host \
-e http2.headers.authority -e http3.headers.authority
```

## Identifying local hostnames

**When to use:** Determining the internal machine names of hosts on the capture, to correlate with asset inventories.

**Actions**

1. From DHCP: open the capture and search the filter for `dhcp` (modern Wireshark dissector name; the legacy `bootp` name is deprecated).
2. From NBNS: search the filter for `nbns` and read the NetBIOS name registrations.
3. Alternative filters: `dhcp.option.hostname`, `nbns.name`.

## TLS decryption with the server private key

**When to use:** You hold the server's RSA private key and the traffic used a key exchange that the server key can unwrap.

**Preconditions:** Server private key file + its password; the RSA key must correspond to the certificate used in the session; works only for limited cases (no forward secrecy). For TLS 1.3 / ECDHE traffic this does not work — use session keys.

**Actions**

1. Go to `Edit > Preferences > Protocols > TLS`.
2. Click `Edit` and add an entry with IP, Port, Protocol (HTTP), Key file path, and key password.
3. Reload the capture.

## TLS decryption with symmetric session keys

**When to use:** The practical route for modern TLS 1.3 and QUIC/HTTP/3 decryption.

**Preconditions:** `SSLKEYLOGFILE` enabled in the browser (Firefox and Chrome both support it) or captured elsewhere; keys must match the captured sessions.

**Actions**

1. On the client host, search the environment for the variable: `SSLKEYLOGFILE`.
2. If the capture is `pcapng`, check for embedded decryption secrets before touching the host filesystem:
3. Import the key log via `Edit > Preferences > Protocols > TLS` → `(Pre)-Master-Secret log filename`.

```bash
editcap --extract-secrets capture.pcapng tls-secrets.txt
```

4. Confirm the decrypted dissector appears (HTTP, HTTP/2, HTTP/3) after applying the key file.

```bash
tshark -r capture.pcapng -o tls.keylog_file:keys.log -Y http -T fields -e http.host -e http.request.uri
```

## Extracting an APK from ADB traffic

**When to use:** An Android Debug Bridge session transferred an APK and you need the binary from the pcap.

**Preconditions:** Python with `scapy` installed; the ADB TCP session must be captured and the payload visible (not TLS-wrapped).

**Actions**

1. Load the capture and inspect the ADB stream for the `DATA` framed writes.
2. Run the extraction script below; it concatenates the payload chunks and strips the ADB `DATA` header bytes.

```python
from scapy.all import *

pcap = rdpcap("final2.pcapng")

def rm_data(data):
    splitted = data.split(b"DATA")
    if len(splitted) == 1:
        return data
    else:
        return splitted[0]+splitted[1][4:]

all_bytes = b""
for pkt in pcap:
    if Raw in pkt:
        a = pkt[Raw]
        if b"WRTE" == bytes(a)[:4]:
            all_bytes += rm_data(bytes(a)[24:])
        else:
            all_bytes += rm_data(bytes(a))
print(all_bytes)

f = open('all_bytes.data', 'w+b')
f.write(all_bytes)
f.close()
```

3. Recover the file: `mv all_bytes.data app.apk` and verify with `unzip -l app.apk` or `apksigner verify app.apk`.

## Practice corpora

**When to use:** Building or refreshing packet-analysis technique against known traffic.

**Actions**

1. Download free pcap challenges from `https://www.malware-traffic-analysis.net/`.
2. Solve them with the filters and follow methods above, then check the published walkthrough.
