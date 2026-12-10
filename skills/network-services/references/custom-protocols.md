# Custom UDP RPC Enumeration & File-Transfer Abuse

## RMC Datagram Field Layout

**When to use:** You have captured or can craft UDP traffic belonging to a proprietary RPC stack and need to know which byte ranges carry routing information before replaying or mutating calls.

Every datagram dispatched by `RMC_CallMessage` inside `NetComEngine3.dll` is parsed into exactly five fields, in this order:

| Field | Purpose |
| ID | RPC verb (16-bit) |
| Flags | Transport modifiers (reliability, ordering) |
| Source | Object ID of the caller |
| TargetObject | Remote object instance |
| Method | Method index inside the target class |

```text
[1] ID (16-bit) | Flags | Source | TargetObject | Method
```

**Actions**

1. Treat the 16-bit `ID` as the verb selector and the `Method` index as a lookup into the *target class*, not a global function table — the same method index means different things on different objects.
2. Read `Source` and `TargetObject` as object IDs; preserve them unmodified when replaying a call so the server-side object graph resolves.
3. Leave `Flags` alone for replays unless you are deliberately testing reliability or ordering behavior; altered flags can cause the stack to drop or reorder the message before dispatch.
4. Record the raw hex of every datagram you replay so a failed call can be diffed against a known-good capture.

**Preconditions:** Access to the datagram bytes (capture, proxy, or a client-side hook on the send path). Layout applies to the unpatched `NetComEngine3.dll` implementation used by Anno 1404: Venice; other titles may reorder or extend the header.

---

## Mapping Proprietary RPC Objects with Frida

**When to use:** The target is a locally installed, unmodified game binary that loads its own UDP RPC DLL, and you need the remotely reachable object/method surface without traffic captures or symbol leaks.

**Preconditions**

- The target build is running locally and the RPC module is loaded in-process (Anno 1404: Venice: `NetComEngine3.dll`).
- Two translator helpers exist in the module and are callable from an injected script:
  - `ClassToMethodName()` — turns a method index into a readable method name.
  - `TargetName()` — turns an object ID into a readable object name.
- Helper names are unstripped. In patched, renamed, or stripped builds the translators are absent or relocated and this technique yields nothing.

**Actions**

1. Hook or inject into the client process before the multiplayer session starts so the RPC module is resolved and its base address is known.
2. Resolve the two translators in the loaded module and confirm they return sane strings for at least one known-good ID pair taken from live traffic.
3. Brute-force the **24-bit object ID** space, calling `TargetName()` for each candidate ID and discarding results that are empty or identical to a previously seen name.
4. Brute-force the **16-bit method ID** space against each surviving object, calling `ClassToMethodName()` and keeping non-empty results.
5. Emit a table of `TargetObject ID -> target name -> method ID -> method name` and persist it outside the client process for later request crafting.
6. Cross-check a small sample of the derived mappings by replaying the corresponding live call and confirming the server-side effect matches the method name.

**Notes**

- Enumeration runs entirely inside the client process: no packets are sent, so it works even against servers that reject or rate-limit malformed traffic.
- Deduplicate aggressively by translated name, not by ID — the raw space is far larger than the real object count, and duplicate-name hits are the fastest way to know a range is exhausted.

---

## Method Index to Semantics Mapping

**When to use:** You have the name table from the enumeration pass and now need to decide which calls are worth attempting (state mutation, file movement, privilege or credit change).

**Actions**

1. Group discovered methods by the target object they hang off; methods on a shared class often operate on the caller's own object, which is how file and asset transfers are usually implemented.
2. Prioritize methods whose names imply inbound/outbound transfer, load/save, stream, chunk, or archive operations.
3. For each candidate, capture one live invocation to recover the marshalled argument layout (length-prefixed blobs vs. fixed fields) and the expected `ID` verb used for the transfer session.
4. Record the transfer-relevant fields — sequence/chunk index, total size, path or resource name — and treat them as positional, since the stack is order-sensitive and has no schema.
5. Mark each candidate as *unverified* until a replay reproduces a real server-side effect; a translated name alone does not prove the method is remotely reachable.

**Preconditions:** The helper-based enumeration produced a stable name table; otherwise the mapping step has no input.

---

## Replaying and Mutating RMC Calls

**When to use:** A method and its argument layout are confirmed and you need to exercise it — including altering a target object, method index, or payload to test authorization boundaries.

**Actions**

1. Capture a full request/response pair for the target call, including the UDP source port and any session/handshake preamble.
2. Replay the pair unmodified from the same source port to confirm the harness reproduces the original effect; only then mutate.
3. Mutate one field at a time — `TargetObject` first (cross-object access), then `Method` (class confusion), then the `Flags` field (transport semantics).
4. Compare server responses: silence, error verb, or identical success usually indicates authorization checks, method gating, or sequence/state validation.
5. Log every mutated datagram in hex so findings can be reproduced.

**Preconditions**

- The server is reachable over UDP and does not require hardware-token/session continuity you cannot reproduce.
- Mutating `TargetObject` or `Method` is only meaningful while the server trusts the object ID it receives — many stacks validate that `Source` matches the authenticated session.

---

## File-Transfer Abuse via Custom RPC

**When to use:** A transfer-capable method is identified and you need to determine whether the server-side handler validates paths, extensions, or sizes.

**Actions**

1. Identify the parameter that carries the resource path or filename and the one that carries the file payload; on UDP stacks these are usually split across a control call and one or more data calls.
2. Replay a transfer with a benign, in-scope path first to confirm the flow and to learn the expected chunking and ordering.
3. Test path handling by substituting traversal or absolute-path variants of that same parameter and observing whether the server rejects, normalizes, or writes outside the intended directory.
4. Test size handling by inflating the declared length or chunk count and watching for truncation, buffer errors, or dropped sessions.
5. Test type/extension handling by swapping the file's content class while keeping the same declared path and length.
6. Record, for each attempt: the exact method name, argument values, and the server's response — enough for another operator to re-run the case without re-enumerating.

**Preconditions**

- A working transfer method with a known argument layout (see the mapping step).
- Server-side storage location reachable and writable by the game process for the effect to be observable.
- Test files must stay within scope; keep writes to disposable, non-production paths unless the engagement explicitly authorizes destructive testing.

---

## Coverage Tracking for Proprietary RPC Surfaces

**When to use:** Enumeration spans multiple sessions or multiple binaries and you need to prove the reachable surface was fully covered before reporting.

**Actions**

1. Maintain a per-session ledger: session ID, module hash, translator availability, and the ID ranges swept.
2. Track coverage per method name: `identified`, `replayed unmodified`, `mutated`, `verified effect`.
3. Re-run enumeration after any binary update and diff the name tables — a changed or stripped helper usually signals a patched build and invalidates earlier mappings.
4. Record explicitly which attack surfaces were *not* testable and why (stripped translators, missing session, encrypted transport), so gaps are visible in the final report.
