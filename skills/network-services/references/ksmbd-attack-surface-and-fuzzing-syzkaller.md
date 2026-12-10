## ksmbd Attack Surface & SMB2/SMB3 Protocol Fuzzing (syzkaller)

**Target scope:** SMB2/SMB3 over TCP against the Linux in-kernel SMB server (ksmbd). Kerberos and RDMA are out of scope to keep the harness small.

**Prerequisites for every technique below:**

- Kernel built with `CONFIG_SMB2_SERVER=y`; ksmbd userspace tools (`ksmbd-tools`) matching the kernel ABI.
- syzkaller built with the SMB2 description support and your custom ksmbd pseudo-syscalls.
- Root on the fuzzing host (or a dedicated VM per target kernel).
- For compression work: kernel with SMB 3.1.1 compression support enabled and a CIFS client built with `CONFIG_CIFS_COMPRESSION=y`.
- For remote coverage: kernel with per-connection `kcov_handle` support in `struct ksmbd_conn` (backport if absent).

---

## Expand ksmbd Attack Surface via Configuration

**When to use:** First step of any ksmbd fuzzing campaign — the default minimal config leaves most of the server untested.

1. Review the existing config and per-share sections.

```
cat /etc/ksmbd/ksmbd.conf
```

2. Enable global-level stateful features: durable handles, server multi-channel, SMB2 leases.
3. Enable per-share features: oplocks (on by default) and VFS objects.
4. Set high connection and credit limits for fuzzing throughput.

```
[global]
map to guest = bad user
guest account = nobody
max connections = 65536
smb2 max credits = 8192
smb2 leases = yes
server multi channel support = yes
durable handles = yes

[fuzz]
path = /srv/ksmbd/fuzz
guest ok = yes
oplocks = yes
vfs objects = acl_xattr streams_xattr
```

5. Reload the server and confirm the values took effect.

```
sudo systemctl restart ksmbd
```

**Why each toggle matters:**

| Toggle | Code reached |
|---|---|
| `smb2 leases` | `smb2pdu.c` dispatch, lease break handling in `oplock.c` |
| `durable handles` | reconnect handling, persistent FID lifetime |
| `server multi channel support` | session table races; experimental in `ksmbd.conf(5)` — fuzz-only knob |
| `oplocks` | `oplock.c` request/break paths |
| `vfs objects = acl_xattr` | `smbacl.c` security descriptor / ACL parsing |
| `vfs objects = streams_xattr` | alternate data stream (named stream) paths |
| (default) | `ndr.c` NDR encode/decode, `vfs.c`, `vfs_cache.c` |

Multi-channel and durable handles change object lifetimes and state machines, which is where UAF, refcount, and OOB bugs tend to surface.

**Precondition caveat:** exact option names depend on your distro's `ksmbd-tools` version. Verify against `ksmbd.conf(5)` before relying on a knob.

---

## Authentication and Rate-Limiting Adjustments for Fuzzing

**When to use:** Any harness that must complete SMB3 session setup. Kerberos is out of scope.

1. Allow guest access with `map to guest = bad user` so unknown users fall back to GUEST.
2. Ensure NTLMv2 is accepted; patch the policy if the server rejects it.
3. Patch out strict credit checks when experimenting — post-hardening for CVE-2024-50285 makes simultaneous-operation crediting stricter and will reject fuzzed sequences early.
4. Raise `max connections` (e.g. `65536`) and `smb2 max credits` to avoid early rejection under high throughput.

**Precondition:** these relaxations are fuzzing-only. Never ship them in production.

---

## Stateful Harness: Extract Resources and Chain Requests

**When to use:** Any deep-path coverage goal — SMB is stateful and most handlers are unreachable without IDs returned by earlier responses.

1. Run one fuzzer process that shares authentication and session state; syzkaller still injects concurrency by marking ops async and rerunning internally.
2. Strip the 4-byte SMB-over-TCP framing header before parsing.
3. Cache `SessionId`, `TreeID`, `PersistentFileId`/`VolatileFileId` from responses and reuse them in later requests (`smb2_create` → `smb2_ioctl` → `smb2_close`).
4. Evaluate whether syzkaller's experimental `reset_acc_state` is worth its throughput cost for your target.

```
// process response. does not contain +4B PDU length
void process_buffer(int msg_no, const char *buffer, size_t received) {
uint16_t cmd_rsp = u16((const uint8_t *)(buffer + CMD_OFFSET));
switch (cmd_rsp) {
case SMB2_TREE_CONNECT:
if (received >= TREE_ID_OFFSET + sizeof(uint32_t))
tree_id = u32((const uint8_t *)(buffer + TREE_ID_OFFSET));
break;
case SMB2_SESS_SETUP:
// The harness expects its first successful session-setup response here.
if (msg_no == 0x01 && received >= SESSION_ID_OFFSET + sizeof(uint64_t))
session_id = u64((const uint8_t *)(buffer + SESSION_ID_OFFSET));
break;
case SMB2_CREATE:
if (received >= CREATE_VFID_OFFSET + sizeof(uint64_t)) {
persistent_file_id = u64((const uint8_t *)(buffer + CREATE_PFID_OFFSET));
volatile_file_id = u64((const uint8_t *)(buffer + CREATE_VFID_OFFSET));
}
break;
default:
break;
}
}
```

---

## Recover Coverage From ksmbd Worker Threads

**When to use:** When valid traffic reaches the target but coverage plateaus — requests are received on the connection thread and executed asynchronously by `handle_ksmbd_work()` kworkers, so worker-side execution is invisible without plumbing.

1. Prefer a kernel that already includes per-connection `kcov_handle` support; backport it into fuzz-only labs otherwise.
2. Tie the KCOV handle to `struct ksmbd_conn`, not to individual `ksmbd_work` items — one connection queues multiple outstanding requests.
3. Re-measure coverage after enabling leases, multi-channel, and durable handles; those features amplify async workqueue traffic and gain the most from remote coverage.

---

## Hybrid Harness: Bootstrap Pseudo-Syscall Plus Typed Resources

**When to use:** When you want ordering visible to the fuzzer without building one giant blob-oriented pseudo-syscall (syzkaller discourages overusing pseudo-syscalls; hybrid makes minimization and crossover cheaper).

1. Keep the custom pseudo-syscall for bootstrap only: negotiate, session-setup, tree-connect.
2. Export returned identifiers as syzkaller resources.
3. Model each follow-up operation as its own call taking those resources.

```
resource ksmbd_sess[int64]
resource ksmbd_tree[int32]
resource ksmbd_fid[int64]

syz_ksmbd_bootstrap(..., sess ptr[out, ksmbd_sess], tree ptr[out, ksmbd_tree])
syz_ksmbd_create(..., sess ksmbd_sess, tree ksmbd_tree, fid ptr[out, ksmbd_fid])
syz_ksmbd_setinfo_acl(..., sess ksmbd_sess, tree ksmbd_tree, fid ksmbd_fid, ...)
syz_ksmbd_close(..., sess ksmbd_sess, tree ksmbd_tree, fid ksmbd_fid)
```

---

## Fuzz SMB 3.1.1 Compression Transforms

**When to use:** When the corpus consists only of `\xfeSMB` requests — the compression parser is never entered. ksmbd decodes a `\xfcSMB` transform before normal SMB command dispatch; the general-purpose codec is LZ77, and chained transforms can use Pattern_V1 when negotiated.

1. Confirm the server's NEGOTIATE response advertises compression before spending fuzz time here.
2. Collect a valid seed: start the capture, then mount with compression and write compressible data larger than a page.

```
sudo tcpdump -i lo -s 0 -w ksmbd-compress.pcap 'tcp port 445' # start before mounting
sudo mount -t cifs //127.0.0.1/fuzz /mnt/ksmbd -o vers=3.1.1,guest,compress
python3 -c 'open("/mnt/ksmbd/compress-seed", "wb").write(b"A" * 65536)'
```

**Precondition:** client kernel needs `CONFIG_CIFS_COMPRESSION=y`.

3. Verify the capture actually contains a compressed WRITE — the mount option alone does not prove one was sent. Capture from the start of negotiation.
4. Import the complete framed request (not just the inner SMB2 payload) via the pcap-to-ANYBLOB workflow below.
5. Mutate one boundary at a time, keeping a valid baseline plus one-byte-short variants:

| Boundary | Cases to emit |
|---|---|
| Unchained `Offset` | bytes remaining after the 16-byte transform header |
| `OriginalCompressedSegmentSize` | vs. actual decompressed length |
| Algorithm / flags | unsupported algorithm IDs, unknown flag bits |
| Chained payload `Length` | exact vs. short |
| `Pattern_V1` repetition count | valid vs. off-by-one |

6. Continue fuzzing the inner command with the stateful identifiers once decompression succeeds; the decoder must reject malformed transforms before treating output as an SMB2 request.
7. If signing or encryption is active, do not replay a raw captured packet — rebuild the transform and its integrity wrapper inside the live session.

---

## Grammar-Driven SMB2 Generation (Valid PDUs)

**When to use:** When blind mutation is not reaching dispatchers and IOCTL handlers. Translate Microsoft Open Specifications SMB2 structures into a fuzzer grammar so generated PDUs are structurally valid.

1. Add a grammar entry per command, starting with the highest-value IOCTL.
2. Encode structure sizes and offsets as constants/offsets so the generator cannot misplace them.

```
smb2_ioctl_req {
Header_Prefix SMB2Header_Prefix
Command const[0xb, int16]
Header_Suffix SMB2Header_Suffix
StructureSize const[57, int16]
Reserved const[0, int16]
CtlCode union_control_codes
PersistentFileId const[0x4, int64]
VolatileFileId const[0x0, int64]
InputOffset offsetof[Input, int32]
InputCount bytesize[Input, int32]
MaxInputResponse const[65536, int32]
OutputOffset offsetof[Output, int32]
OutputCount len[Output, int32]
MaxOutputResponse const[65536, int32]
Flags int32[0:1]
Reserved2 const[0, int32]
Input array[int8]
Output array[int8]
} [packed]
```

---

## Prioritise CREATE Contexts, ACLs, and Named Streams

**When to use:** When the corpus only contains generic open/read/close traffic. Recent upstream fixes landed in parser families that stay invisible otherwise.

1. Model lease and durable-handle blobs explicitly instead of mutating the whole create-context chain as one opaque buffer.
2. Emit CREATE-context variants: truncated `DataOffset`/`DataLength` pairs, v1 and v2 durable reconnects, reconnects carrying stale persistent IDs.
3. Fuzz SET_INFO and QUERY_INFO with malformed owner/group/DACL offsets, undersized ACEs, `num_subauth` of 0 and 2, large ACE counts, partial descriptors — requires `acl_xattr` enabled.
4. With `streams_xattr` enabled, open `file:stream` paths and exercise CREATE → WRITE/READ → CLOSE using large offsets, reconnects, and sparse lengths.
5. Build compound chains that starve the second response:
   - READ → QUERY_INFO(Security)
   - QUERY_DIRECTORY → QUERY_INFO(FILE_ALL_INFORMATION)
   - READ → QUERY_INFO(EA)

Keep the create-context, ACL, and named-stream objects non-opaque so syzkaller spends mutations on the fields that gate parser depth rather than on packet noise.

---

## Add Compound and Reconnect Scenarios to the Corpus

**When to use:** When request parsing is covered but response builders and cross-connection lifetime handling are not.

1. Compound related operations: keep `NextCommand` grammar-valid and starve the second response with a first command that consumes most of the shared output buffer.
2. Truncated trailing compounds: keep `NextCommand` internally consistent but let the final chained element end exactly at the 64-byte SMB2 header boundary, or 1–2 bytes beyond it, forcing the parser to prove `StructureSize2` is readable before touching it. This tail shape triggered an OOB read in `ksmbd_smb2_check_message()` upstream — seed it explicitly.
3. Related-operation SessionId: in follow-up compound commands emit `SessionId = 0xffffffffffffffff` alongside a valid first request to hit the related-operation branch instead of the normal session lookup path.
4. Multichannel and durable reconnects: reuse the same `ClientGUID`, `SessionId`, `TreeId`, and persistent file IDs across two sockets, then race second-channel SESSION_SETUP / reconnect against LOGOFF, disconnect, or scavenger cleanup.

**Mutation knobs to apply to those scenarios:**

| Knob | Target |
|---|---|
| `OutputBufferLength` | response-buffer misaccounting in compound QUERY_INFO |
| security-info masks | QUERY_INFO security descriptor path |
| `FileInfoClass` / `InfoType` combinations | QUERY_INFO dispatch |
| Filenames nearly filling the reply space after UTF-16 expansion | length miscalculation |
| EA names/values consuming the residual buffer exactly, still requiring 1–3 bytes of 4-byte alignment padding | padding misaccounting |

---

## Directed Fuzzing With focus_areas

**When to use:** When specific functions/files have weak coverage and you want to overweight them. syzkaller's `focus_areas` is experimental.

1. Identify weakly covered targets (for example `smb_check_perm_dacl`, `fs/smb/server/`).
2. Add a focus block to the syzkaller config JSON.

```
{
"focus_areas": [
{"filter": {"functions": ["smb_check_perm_dacl"]}, "weight": 20.0},
{"filter": {"files": ["^fs/smb/server/"]}, "weight": 2.0},
{"weight": 1.0}
]
```

3. Use it to construct valid ACLs that hit arithmetic/overflow paths in `smbacl.c` — a malicious security descriptor with an oversized `dacloffset` reproduces an integer overflow.

Minimal reproducer builder:

```
import struct

def build_sd():
sd = bytearray(0x14)
sd[0x00] = 0x00
sd[0x01] = 0x00
# revision, sbz1, control, offset_owner, offset_group, offset_sacl, offset_dacl, owner_sid, group_sid, sacl, dacl
struct.pack_into('<I', sd, 0x04, 0x80000000 | 0x00000004)  # control: SELF_RELATIVE | DACL_PRESENT
struct.pack_into('<I', sd, 0x0C, 0xFFFFFFFF)  # offset_dacl: oversized -> overflow
return bytes(sd)
```

---

## Breaking Coverage Plateaus With ANYBLOB

**When to use:** When structurally-valid generation stalls. syzkaller's anyTypes (ANYBLOB/ANYRES) collapse complex structures into generically-mutating blobs.

1. Capture real SMB traffic and export payloads.

```
# Extract SMB payloads to JSON
# tshark -r smb2_dac_sample.pcap -Y "smb || smb2" -T json -e tcp.payload > packets.json
```

2. Convert payloads into syzkaller programs calling your pseudo-syscall (e.g. `syz_ksmbd_send_req`).

```
import json, os
os.makedirs("corpus", exist_ok=True)

with open("packets.json") as f:
data = json.load(f)
# adjust indexing to your tshark JSON structure
packets = [e["_source"]["layers"]["tcp.payload"] for e in data]

for i, pkt in enumerate(packets):
pdu = pkt[0]
pdu_size = len(pdu) // 2 # hex string length → bytes
with open(f"corpus/packet_{i:03d}.txt", "w") as f:
f.write(
f"syz_ksmbd_send_req(&(&(0x7f0000000340))=ANY=[@ANYBLOB=\"{pdu}\"], {hex(pdu_size)}, 0x0, 0x0)"
)
```

3. Pack the seeds for reuse.

```
syz-db pack corpus
```

**Higher-value captures to seed deliberately:**

- Lease negotiation and lease-break traces
- Durable-handle reconnects and reconnect failures
- SET_INFO / QUERY_INFO packets carrying security descriptors
- Named-stream paths (`file:stream`) with `streams_xattr` enabled
- IOCTL-heavy traces (FSCTL, pipe, share-management) rather than only directory enumeration

---

## Sanitizers: Beyond KASAN

**When to use:** Always, in parallel with KASAN.

| Sanitizer | Detects | Note |
|---|---|---|
| KASAN | heap UAF / OOB | primary detector for heap bugs |
| UBSAN / KUBSAN | declared-bounds mistakes KASAN misses | array-index semantics |
| KCSAN | data races | triage each report; many are low-impact or intentionally tolerated here |

**UBSAN declared-bounds example.** Setting `num_subauth = 0` triggers an in-struct OOB read of `sub_auth[-1]`:

```
id = le32_to_cpu(psid->sub_auth[psid->num_subauth - 1]);
struct smb_sid {
__u8 revision; __u8 num_subauth; __u8 authority[NUM_AUTHS];
__le32 sub_auth[SID_MAX_SUB_AUTHORITIES]; /* sub_auth[num_subauth] */
} __attribute__((packed));
```

---

## Throughput and Parallelism Notes

**When to use:** When choosing worker count or interpreting coverage numbers.

1. Prefer a single fuzzer process sharing authentication/state — more stable on ksmbd, still surfaces races/UAFs via syzkaller's internal async executor.
2. Scale out by running multiple VMs, not multiple processes on one host.
3. Treat published coverage figures (roughly 60% of `fs/smb/server` functions, 70% of `smb2pdu.c`, hundreds of SMB commands/second across multiple VMs) as environment-specific observations, not guarantees; function coverage under-represents state-transition coverage.

---

## Operational Checklist

| # | Action | Verify |
|---|---|---|
| 1 | Enable durable handles, leases, multi-channel, oplocks, VFS objects | `ksmbd.conf` + `systemctl restart ksmbd` |
| 2 | Guest access + `map to guest`; accept NTLMv2; patch out credit limits; raise `max connections` | session setup succeeds under load |
| 3 | Stateful harness caching SessionId/TreeID/FileIDs, chaining create → ioctl → close | coverage grows past open/read/close |
| 4 | SMB2 PDU grammar for structural validity | no mass `StructureSize` rejections |
| 5 | `focus_areas` overweighting weakly covered functions (e.g. `smb_check_perm_dacl`) | function-level coverage delta |
| 6 | ANYBLOB seeds from real pcaps; pack with `syz-db` | coverage percent jump |
| 7 | KASAN + UBSAN; triage UBSAN declared-bounds | crash triage log |
| 8 | Compound sequences and multi-socket reconnects; mutate `NextCommand`, related-op SessionId, `OutputBufferLength`, EA padding, UTF-16 filename expansion boundaries | new crash signatures |
