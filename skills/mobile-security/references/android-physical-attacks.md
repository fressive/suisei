# Android Physical Attacks — Field Playbook

## Scope and threat model

Physical attacks target the device as an object, not the app as software. Two device states determine every technique below.

| State | Definition | CE (Credential Encrypted) status | Consequence for the attacker |
|---|---|---|---|
| BFU (Before First Unlock) | Booted, user has not unlocked since boot | Keys sealed; CE storage cryptographically protected | Offline brute-force of the credential is the only route to CE data |
| AFU (After First Unlock) | User unlocked at least once this boot | CE keys resident in memory | Lockscreen is a UI barrier; attack the unlocked-state surface instead |

Preconditions for every technique below:

- Physical possession of the device (all techniques).
- For BFU offline attacks: the ability to boot or read raw storage — boot ROM exploit, vendor download mode, or root with `fastboot`/`adb` access.
- For AFU attacks: the device must be booted and previously unlocked (CE keys already live in memory).

## Android credential path

**When to use:** Understand which component to attack before touching a device; lockscreen UI bypass and TEE compromise are not interchangeable.

1. Gatekeeper verifies PIN/pattern/password and rate-limits guesses.
2. Keymaster / KeyMint releases authentication-bound keys only after validating a Gatekeeper token.
3. Synthetic Password derives the CE (fscrypt) key material.
4. StrongBox / Weaver, when present, moves secret material and throttling into a separate hardened chip.

Implication: on FBE devices, TEE compromise alone does not yield CE plaintext — the credential-derived material used to decrypt the Synthetic Password is still required.

## Artifact locations for rooted/physical analysis

**When to use:** You already have root or raw flash access and need the credential-derivation material.

| Artifact | Path |
|---|---|
| Synthetic Password scrypt parameters + salt | `/data/system_de/<user>/spblob/` |
| Background task snapshots (AFU) | `/data/system_ce/0/snapshots/` |

## BFU attack pattern on devices without a Secure Element

**When to use:** Target has no real Secure Element / StrongBox-backed Weaver path; you want CE plaintext offline.

Preconditions: boot ROM vulnerability, or a vendor mode (MediaTek Download Mode, Qualcomm EDL), plus the ability to flash.

1. Gain pre-OS code execution via Boot ROM bug or vendor download mode (MediaTek Download Mode / Qualcomm EDL).
2. Patch the early boot chain so later stages no longer verify signatures.
3. Load a modified Trusted OS / TEE and patch Gatekeeper to accept arbitrary credentials.
4. Abuse Keymaster to recover intermediate key material.
5. Extract the encrypted Synthetic Password and brute-force the credential offline.

The offline step converts device-side rate limiting into attacker-side compute:

```
for candidate in candidates:
    stretched = scrypt(candidate, salt, params_from_spblob)
    applicationId = derive_application_id(stretched, other_material)
    plaintext = aes_gcm_decrypt(encrypted_synthetic_password, applicationId)
    if gcm_tag_valid(plaintext):
        return candidate
```

MediaTek early-boot specifics: review the MediaTek Secure Boot Bl2 bypass write-ups for the affected revision. Public tooling such as MTKClient makes several MediaTek Boot ROM / download-mode workflows practical on affected chipsets.

## Biometric TA AuthToken forgery

**When to use:** Device has root, but you want BFU/CE access without patching Gatekeeper — the biometric Trusted Application shares the AuthToken HMAC trust domain.

Key structure and fields:

- `hw_auth_token_t` is a fixed 69-byte structure: `challenge`, `user_sid`, `authenticator_id`, `authenticator_type`, `timestamp`, and a trailing 32-byte HMAC-SHA256 over the prefix using a per-boot shared secret.
- `authenticator_type = 1` is the value Gatekeeper/PIN tokens use.
- Keymaster / KeyMint validates the HMAC, freshness, SID binding, and expected authenticator type before releasing key operations.

Common flaws in vendor biometric TAs:

| Flaw | Behavior |
|---|---|
| Signing oracle | A TA command (e.g. `GET_AUTH_OBJ`-style) accepts an arbitrary 69-byte buffer and HMAC-signs it without checking that a match occurred |
| Result oracle + verifier confusion | TA emits a valid type-2 biometric token without a real match, and Keymaster accepts it for operations that should require type-1 |
| Error-path secret leakage | HMAC verification failures print or return the shared 32-byte per-boot HMAC key via TrustZone logs, shared memory, or `dmesg`-reachable secure logs |
| TA memory disclosure / corruption | OOB read or arbitrary-read leaks plaintext per-boot HMAC keys from heap/stack/BSS after defeating weak TA ASLR |

Attack steps:

1. Obtain Android root / kernel EL1 R/W.
2. Invoke the biometric TA directly with `libTEEC` or an equivalent TEE client.
3. Forge or request a signed Gatekeeper-typed AuthToken (type 1).
4. Pass that token to Keymaster / KeyMint to decrypt the first-stage Synthetic Password blob.
5. Brute-force the real PIN offline, using the AES-GCM tag as the correctness oracle.

```
at = forge_gatekeeper_authtoken()  # type = 1, HMAC valid
spblob = read('/data/system_de/<user>/spblob/...')
intermediate = keymaster_decrypt(at, spblob)

for pin in range(1_000_000):
    key = derive_synthetic_pw(intermediate, pin)
    if aes_gcm_decrypt(intermediate, key):
        return pin
```

Operational notes:

- BFU impact requires a forged type-1 / Gatekeeper token that Keymaster accepts before first unlock.
- AFU-only cases exist where the device incorrectly accepts biometric type-2 tokens after first unlock.
- Multiple dormant fingerprint TAs in one firmware image widen the attack surface: each may hold the same per-boot AuthToken HMAC material.
- StrongBox / Weaver-backed designs blunt this chain — recovering the Keymaster-gated intermediate is not always enough to obtain an offline brute-force oracle.

## StrongBox / Weaver changes the brute-force model

**When to use:** Assessing whether a credential recovery attempt is feasible on a modern device with a separate Secure Element.

Preconditions: device uses Weaver backed by a separate Secure Element / StrongBox.

1. Attempting to compromise Android — even the full TEE — is usually insufficient to obtain an offline brute-force primitive.
2. Verify the Weaver secret still resides inside the separate chip.
3. Verify throttling is enforced by hardware outside the main SoC.
4. Expect guesses to remain online only, sometimes with exponential backoff.

Result: short PINs remain weak; long alphanumeric passwords become substantially resistant on properly implemented StrongBox devices.

## AFU USB exploitation

**When to use:** Device is AFU and you want app data without attacking the password at all.

Preconditions: device booted, previously unlocked since boot, USB port reachable by an attacker-supplied peripheral.

Reachable USB attack surfaces while locked:

| Class | Target |
|---|---|
| HID | Input/keystroke handling drivers |
| USB Audio / ALSA | Audio driver descriptor parsing |
| UVC | Video class request handling |
| MTP / MSC | File transfer protocol handlers |

Steps:

1. Emulate a malicious USB peripheral (Raspberry Pi Zero / Facedancer-class hardware, or a software USB device stack).
2. Present crafted descriptors and reports to the reachable drivers.
3. Trigger memory corruption or information leaks in the kernel driver.
4. Escalate to kernel code execution.
5. Read already-decrypted CE storage; treat the lockscreen as irrelevant from this point.

Post-exploitation pivot: full filesystem extraction, app databases, cached tokens, message previews, and application secrets still resident in memory.

## iOS parallel: USB policy bugs

**When to use:** Scope includes Apple targets or cross-platform mobile physical testing.

- Older A5–A11 devices: boot ROM class attacks (checkm8 is the classic example).
- Newer iPhones: focus on AFU USB access and USB Restricted Mode bypasses.
- Example of a policy-enforcement bug: a privileged path re-enables USB data on a locked device (CVE-2025-24200 class of bug).

## Defender-side takeaways

- Assume an AFU device with reachable USB can yield filesystem-level compromise.
- App-level defense: add an independent cryptographic boundary (app-layer encryption with keys not resident in CE) so filesystem extraction does not expose app secrets.
- Treat biometric TAs and Keymaster/KeyMint as one trust domain; an issue in any member lets an attacker mint tokens for the others.
- Rate-limit and backoff enforced only in the SoC are bypassable; hardware-enforced throttling (Weaver/StrongBox) is not.
