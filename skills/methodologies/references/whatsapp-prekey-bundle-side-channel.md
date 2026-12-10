## Prekey Bundle Depletion

**When to use:** You hold a valid WhatsApp account, know the target's phone number in E.ANP form, and want to force the server to hand out one-time prekeys — either to measure key-reserve state or to strip forward secrecy from newly established sessions.

**Preconditions:**
- A working WhatsApp account on a second device/SIM (the attacker account).
- Target phone number in E.ANP format (country code, no `+`, no leading zero).
- Network access to WhatsApp servers; the handshake is a normal client operation, so no special port or certificate handling is needed.
- Behavior is implementation-dependent — validate against your own companion devices before drawing conclusions about a target.

**Actions:**
1. Establish the probe session as the attacker account, authenticated against the target's device set.
2. Request the target's prekey bundle (a "Prekey Pogo" query in the reference artifact; any WhatsApp client that performs a normal handshake performs the same consumption).
3. Repeat the request until the response omits the one-time prekey entry.
4. Record per response: device JID, bundle timestamp `t`, signed-prekey ID `skey.id`, and presence/absence of the one-time `key.id`.

```bash
git clone https://github.com/sbaresearch/prekey-pogo
cd prekey-pogo
./setup.sh
go run .
```

**Notes:**
- Each request consumes one server-held one-time prekey even if no message is ever sent.
- This is a server-side probe and is independent of client delivery-receipt timing; no ciphertext or victim-side ack is required.
- The published artifact intentionally ships without automated depletion or server-clogging capability — depletion here is manual and rate-limited by your own patience, not automated flooding.

## Device Bundle Enumeration and Client Fingerprinting

**When to use:** You want to enumerate the target's paired devices (phone vs. companions) and fingerprint which client implementation each device runs.

**Preconditions:**
- Attacker account paired/queried via the Prekey Pogo companion session.
- Artifact exposes the interactive `target`, `devices`, `prekey` (primary device) and `combine` (all devices) commands.

**Actions:**
1. Pair the artifact with the attacker account.
2. Run `target <phone-number>` to select the target and list device JIDs.
3. Run `devices` to enumerate the device set.
4. Run `prekey` for the primary device (device ID 0) and `combine` to pull every device's bundle.
5. Classify each entry using the fingerprint table below.

| Field | Meaning |
|---|---|
| device JID | Stable per-device identifier; group by this, not by index |
| device ID | `0` = phone; nonzero = companion/linked client |
| bundle timestamp `t` | Server-side bundle freshness marker |
| `skey.id` | Signed-prekey identifier |
| `key.id` present? | Whether a one-time prekey was returned this time |

**Signed-prekey ID as implementation fingerprint (observed, not protocol-guaranteed):**

| Client | Initial signed-prekey ID |
|---|---|
| Android | `0` |
| iOS / macOS | random value |
| WhatsApp Web / Windows Desktop | `1` |

**Notes:**
- Treat the fingerprint table as an implementation observation from the tested versions only; it is not an immutable protocol rule and may shift between releases.
- The phone is not always the most interesting target: the oracle in the next section must be applied per device JID.

## Refill Timing as an Online-Status Oracle

**When to use:** You want to infer whether a specific device is online (or has recently been online) without delivering any message, and without relying on read receipts or delivery RTT.

**Preconditions:**
- A calibration device you own, to establish baseline key-reserve and refill latency for your target's client family.
- The attacker account can repeatedly fetch the target device's bundle.
- Stable per-device JID mapping established beforehand (enumeration above).

**Actions:**
1. **Calibrate on your own device.** Repeatedly fetch your device's bundle until the response stops returning a one-time `key.id`. Record the last observed `t` and the last seen key IDs.
2. **Determine the refill threshold.** In the reported WhatsApp tests, the server prompted the client to refill below 11 remaining keys, and clients uploaded a batch of 812 new keys.
3. **Deplete the target device.** Drive the target device's one-time key reserve to empty via repeated bundle requests.
4. **Re-query after a controlled interval.** Watch for a newly present one-time `key.id` and an advanced bundle timestamp `t`.
5. **Interpret.** New one-time key + advanced `t` ⇒ the device uploaded a fresh prekey batch ⇒ it was online and talking to the server during the window.

| Observation | Inference | Confidence |
|---|---|---|
| New one-time `key.id`, `t` advanced | Device uploaded fresh batch — device was online in interval | Strongest signal |
| No new key, `t` unchanged | No upload observed in interval | Weak; offline *or* still-online-but-not-refilling |
| Delayed refill | Suggests offline | Suggestive only |

**Notes:**
- Apply the procedure per device JID; companions and the phone have independent refill schedules.
- A delayed refill only *suggests* offline. Background scheduling, network loss, and client-specific refill latency all produce the same observation. Absence of a refill is not proof of absence of activity.
- Unlike receipt-RTT probes, no delivered ciphertext and no victim-side acknowledgement is involved.

## Sustained Oracle Operation**When to use:** You need continuous monitoring of a target's presence over hours or days rather than a one-shot check.

**Preconditions:**
- The public artifact does **not** support this: it demonstrates manual queries only. You must build or adapt a custom WhatsApp client capable of repeated, automated prekey retrieval against one device JID.
- Rate limiting and account lockout are the practical constraints; the server will not serve unlimited bundle requests.
- Preserve a per-device JID → key-ID → timestamp log, or you cannot distinguish a refill from a fresh session.

**Actions:**
1. Wrap the bundle fetch in a loop with jittered intervals; keep intervals above what the server tolerates for repeated key pulls.
2. Log `t`, `skey.id`, `key.id` on every pull so depletion/reset cycles are reconstructable after the fact.
3. Emit an "online" event on `key.id` presence + advanced `t`; emit nothing (not "offline") on a null result.
4. Rotate the attacker account if pulls begin failing.

**Notes:**
- Every query consumes a one-time key. There is no free read: sustained monitoring means sustained key consumption.
- Keep the reserve empty only if the key-consumption side effect is acceptable for the engagement.

## Impact Assessment: Forward Secrecy Downgrade

**When to use:** You need to state the realistic impact of a depleted one-time prekey reserve in a report, and avoid overclaiming plaintext exposure.

**Preconditions:**
- Target has, or will have, new sessions established while its reserve is empty.

**Actions:**
1. Empty the one-time prekey reserve on the target device (depletion procedure above).
2. Note which sessions are affected: only sessions established *after* depletion, and only their *initial* messages.
3. Do not claim plaintext recovery from depletion alone.

| Claim | Valid? | Why |
|---|---|---|
| Missing one-time prekey weakens forward secrecy for initial messages of a new session | Yes | X3DH session establishment lacks a one-time prekey contribution |
| Depletion alone exposes plaintext | No | Requires E2EE ciphertext plus later compromise of the relevant long-term and medium-term private keys |
| Established sessions are downgraded | No | Existing sessions are not automatically downgraded |
| Existing users' new sessions to the target are affected | Yes | Other users can establish new sessions without a one-time prekey, reducing forward secrecy until a fresh ratchet step |

**Notes:**
- Frame depletion as a **precondition amplifier**: it removes one X3DH ingredient so that a later key compromise becomes more damaging for the affected initial messages.
- A ratchet step restores protection once a fresh one-time prekey is available.

## Reporting and Evidence Handling

**When to use:** You are writing up the finding and need reproducible evidence.

**Actions:**
1. Preserve the raw bundle responses: device JID, `t`, `skey.id`, `key.id` presence.
2. Preserve your calibration log (owned device depletion→refill cycle) alongside the target log — the baseline is what makes the target observation meaningful.
3. Record account and client versions used for both the artifact and the target client, since refill thresholds and fingerprints are version-specific.
4. State in the writeup that key-refill thresholds (11 remaining, 812 uploaded) are observed values from the tested WhatsApp versions, not protocol constants.

**Reference material for verification:** X3DH key agreement specification (session-establishment semantics and the role of the one-time prekey), the Prekey Pogo research artifact (behavior and command surface), and the Prekey Pogo paper (measured thresholds, fingerprint observations).
