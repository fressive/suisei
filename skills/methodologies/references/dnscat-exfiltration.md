# DNSCat PCAP Forensics Field Playbook

## Manual DNSCat Stream Recovery with Scapy

**When to use:** You hold a packet capture containing plaintext DNSCat client/server traffic and need to reconstruct the exfiltrated content without running the client, decrypting anything, or relying on a third-party decoder.

**Preconditions:**
- `scapy` importable in the active interpreter.
- Read access to the target `.pcap`.
- DNSCat2 traffic that was **not** tunneled through DNS encryption (no DoT/DoH, no encrypted transport variant).
- Familiarity with the DNSCat2 packet types and header layouts for the version in the capture — dnscat2 defines distinct packet types with different header lengths, so a fixed header size is only valid for the version you have confirmed.
- The DNS suffix used by the operator (the exfiltration domain) is known or discoverable from the capture.

### 1. Survey the capture for DNS exfiltration candidates

Enumerate the DNS questions and the zones they target. Exfiltration traffic stands out as a high-volume, long-label, high-entropy subdomain pattern under one domain.

```bash
tshark -r ch21.pcap -Y 'dns.flags.response==0' -T fields -e dns.qry.name | sort | uniq -c | sort -rn | head -50
```

Actionable steps:

1. List unique queried names and their counts, highest first.
2. Group by the registrable domain to find the operator's channel.
3. Note label count, label length, and character set per candidate domain — these drive the decoding logic in step 3.

### 2. Isolate query-only packets

DNSCat client traffic is query-only; responses may or may not be present in the capture. Filtering on presence of a question without an answer record keeps the stream clean.

Actionable steps:

1. Filter for packets carrying a `DNSQR` record but no `DNSRR` record.
2. Confirm the count is non-zero and matches the volume seen in step 1.
3. If responses exist, you can ignore them; the payload lives in the query labels.

### 3. Decode labels to hex, then to bytes

DNSCat encodes transferred content into DNS label sequences. Two transformations apply, in order:

| Step | Transformation | Tool |
|---|---|---|
| a | Strip the operator's DNS suffix, split on `.` | `str.replace` + `str.split('.')` |
| b | Treat each remaining label as a hex-encoded byte string, concatenate | `bytes.fromhex` (Python 3) / `str.decode('hex')` (Python 2) |
| c | Remove the DNSCat2 protocol header from the front of the reassembled stream | byte offset specific to the packet type |

Actionable steps:

1. Strip the trailing operator domain (e.g. `.jz-n-bs.local.`) from each `qname`.
2. Split the remainder on `.` to get the per-label hex chunks.
3. Concatenate the decoded chunks into a single byte stream.
4. Drop the leading DNSCat-specific header bytes. **Verify the offset for your capture.** In the reference BSidesSF 2017 capture, each decoded query began with 9 bytes of dnscat-specific data before the transferred content. That number is a property of that capture and dnscat2 version — do not assume it elsewhere.
5. Confirm by checking that the remaining bytes are intelligible (text, a file magic number, a script header).

Reference script (Python 2; requires `scapy` and a capture in the same directory):

```python
from scapy.all import rdpcap, DNSQR, DNSRR
import struct

f = ""
last = ""
for p in rdpcap('ch21.pcap'):
if p.haslayer(DNSQR) and not p.haslayer(DNSRR):

qry = p[DNSQR].qname.replace(".jz-n-bs.local.","").strip().split(".")
qry = ''.join(_.decode('hex') for _ in qry)[9:]
if last != qry:
print(qry)
f += qry
last = qry

#print(f)
```

Python 3 equivalent for the hex-decoding step only:

```python
qry = bytes.fromhex(''.join(p[DNSQR].qname.replace(".jz-n-bs.local.", "").strip().split("."))).decode('latin-1')
```

### 4. Deduplicate repeated queries

DNSCat retransmits and the client may re-send the same chunk. The reference script suppresses consecutive duplicates with a `last` comparison before appending to the accumulator. Duplicate removal is a correctness requirement, not an optimization — a naive concatenation yields corrupted output.

Actionable steps:

1. Track the last decoded chunk; append only when it differs.
2. If non-consecutive repeats survive, check whether the capture contains multiple sessions and segment by timestamp gaps.
3. Save the reassembled output.

```python
open('recovered.bin', 'wb').write(f.encode('latin-1'))
```

### 5. Validate the recovered artifact

Actionable steps:

1. `file recovered.bin` — confirm the expected type.
2. `strings -n 6 recovered.bin` — look for readable payload markers.
3. `xxd recovered.bin | head` — check for a file header.
4. Cross-check one chunk by hand against the raw `qname` in the capture to prove the offset and label encoding assumptions hold.

## DNScat-Decoder Stream Extraction

**When to use:** You want a purpose-built Python 3 tool to pull a DNSCat stream out of a capture by domain, instead of hand-rolling the scapy loop. Faster to deploy; less control over header stripping and dedup.

**Preconditions:**
- Python 3 interpreter.
- The decoder script (`dnscat_decoder.py`) obtained from the DNScat-Decoder repository.
- The exfiltration domain for that capture, as the second positional argument.
- Read access to the `.pcap`.

### 1. Place the decoder and the capture together

```bash
cp dnscat_decoder.py sample.pcap .
```

### 2. Run the decoder against the target domain

```bash
python3 dnscat_decoder.py sample.pcap bad_domain
```

Actionable steps:

1. Substitute the actual exfiltration domain for `bad_domain`.
2. Capture stdout to a file for post-processing.
3. Inspect the output for the DNSCat2 protocol header and strip it if the tool does not.
4. Verify against a known-good sample or file magic before trusting the content.

### 3. Cross-validate against the manual method

Actionable steps:

1. Run both the scapy script (previous technique) and the decoder on the same capture.
2. Diff the two outputs after header removal.
3. Disagreements usually mean the wrong header offset, a different dnscat2 version, or a second channel in the capture that only one method captured.

## Offset and Version Verification Checklist

**When to use:** Before committing to a recovered artifact, or when the output is garbled and you suspect a wrong header length.

Actionable steps:

1. Identify the dnscat2 client version in use (from the capture's server banner, the client binary in the environment, or the operator's tooling).
2. Consult the dnscat2 protocol documentation for that version's packet type definitions and header layouts.
3. Confirm whether the stream uses the standard packet types or an alternate encoding — the header size differs per type.
4. Brute-force check candidate offsets and keep the one that yields intelligible output:

```bash
for off in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
  echo "== offset $off =="
  tail -c +$((off+1)) recovered_raw.bin | strings -n 8 | head -5
done
```

5. Record the verified offset alongside the capture and tool version so later analysis of the same host reuses it.

## DNSCat Channel Discovery from a Capture

**When to use:** The exfiltration domain is unknown and you are triaging a capture suspected of DNS tunneling.

**Preconditions:**
- `tshark` with DNS dissector support.
- A capture large enough to contain repeated automated queries.

### 1. Rank domains by query volume and label entropy

```bash
tshark -r suspect.pcap -Y 'dns.flags.response==0' -T fields -e dns.qry.name \
 | awk -F. '{print $(NF-1)"."$NF}' | sort | uniq -c | sort -rn | head -20
```

### 2. Flag abnormally long labels

```bash
tshark -r suspect.pcap -Y 'dns.flags.response==0' -T fields -e dns.qry.name \
 | tr '.' '\n' | awk '{print length($0), $0}' | sort -rn | head -20
```

### 3. Confirm hex-ish character sets

```bash
tshark -r suspect.pcap -Y 'dns.flags.response==0' -T fields -e dns.qry.name \
 | tr '.' '\n' | grep -E '^[0-9a-fA-F]+$' | head -20
```

Actionable steps:

1. Rank candidate domains by combined criteria: query count, label length, label charset.
2. Treat the highest-scoring domain as the tunnel candidate.
3. Feed that domain into the decoder technique above.
4. Cross-check the domain against DNS infrastructure records if you have them — a domain with nameservers but no web records is a common pattern.

## Artifacts to Preserve

**When to use:** You are collecting evidence or handing the analysis to another operator.

Actionable steps:

1. Preserve the original capture unmodified, with a hash:

```bash
sha256sum sample.pcap > sample.pcap.sha256
```

2. Save the reassembled raw stream *before* header stripping, so the offset can be revisited.
3. Save the header-stripped artifact separately.
4. Record the decoder script version, the verified header offset, and the exfiltration domain in a notes file next to the artifacts.
5. Keep the DNS server and tunneling host identifiers for pivoting to other host logs.
6. Note timestamps of first and last query to bound the exfiltration window for log correlation.
