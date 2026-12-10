# Android APK Pentesting Field Playbook

Scope: static/dynamic analysis of a Java Android APK whose flag logic is gated by an in-app counter, plus patching of the APK's Dalvik bytecode to defeat the gate.

## 0. Preconditions and toolchain

| Requirement | Notes |
|---|---|
| `apktool` | 2.x; decompiles resources + smali. `apktool --version` |
| `jadx` | `jadx-gui` or `jadx` CLI; decompiles DEX to Java |
| Android SDK build-tools | `apksigner`, `zipalign` |
| JDK | `keytool` for debug keystore |
| `adb` | device/emulator target |
| Emulator | AVD, or Appetize.io session for observation only (no filesystem/shell) |
| Target APK | Sample under test |

Assumes a non-obfuscated Java target. If `jadx` output shows single-letter class/method names, map them back through smali (the DEX obfuscator keeps the mapping in `smali*/`).

## 1. Observe runtime behavior without touching the binary

**When to use:** First pass on any target APK — you need to know what the app does, what "winning" means, and where the gate triggers.

1. Upload the APK to an isolated emulator service (e.g. Appetize.io) or install it on a disposable local emulator/device. Do this before decompilation; it establishes the baseline behavior you will patch.
2. Launch the app and exercise the normal game flow to a single win. Note: the flag is gated on 1,000,000 wins — reaching it by legitimate play is infeasible, so the win condition itself is the pivot for patching.
3. Capture the crash/log stream during the single win:

```
adb logcat -c && adb logcat | tee app-baseline.log
```

4. Keep the baseline log; after patching you re-run the same flow and diff against it.

## 2. Decode the APK and decompile to Java

**When to use:** Always, before any patching decision — you need the flag-printing method and the counter comparison in both Java (semantics) and smali (patch target).

1. Decode resources and bytecode:

```
apktool d target.apk -o target-decoded
```

2. Decompile DEX to Java:

```
jadx-gui target.apk
```

3. Locate the flag output. In this target class the method that prints the flag is `m()`; find its call sites and the field it checks. Confirm in smali that `m()` exists as a method and note its owning class descriptor (e.g. `Lcom/example/Game;->m()V`).
4. Identify the win counter field (`this.o` in the decompiled class) and the constant 1,000,000 that it is compared against.

## 3. Locate the gate in smali

**When to use:** You have the Java semantics but must patch bytecode.

1. In `target-decoded/smali*/`, open the class containing `m()` and the win counter.
2. Find the comparison site — the branch that skips the flag when the counter has not reached 1,000,000. The pattern is a compare against the literal loaded into a register (`v9`) followed by a conditional branch to `:cond_2`:

```
if-ne v0, v9, :cond_2
```

3. Confirm `v9` holds `0xF4240` (1,000,000) at that point, and that `v0` holds the counter field `this.o`.

## 4. Patch technique: invert the branch condition

**When to use:** Quickest single-instruction change to make the flag path reachable on the first win. Precondition: the flag path is entered when the comparison is *true*; the app still shows a partially transformed flag (see §8).

1. Open the smali file for the game class.
2. Replace the branch so the flag path is taken when the counter *equals* the limit:

```
if-eq v0, v9, :cond_2
```

3. Save the file.

Trade-off: this flips the branch only. It does **not** reproduce the per-win transformation, so the flag text comes out not fully decrypted unless you also address the loop (see §7).

## 5. Patch technique: rewrite the comparison operand

**When to use:** You prefer to keep branch polarity untouched (lower risk of disturbing surrounding control flow) and instead change the value being compared.

1. Leave the branch instruction intact — keep:

```
if-ne v0, v9, :cond_2
```

2. Change the compared constant from 1,000,000 to `1`, so the counter is compared against 1 instead.
3. Locate the constant load that populates `v9` (typically `const v9, 0xf4240`) and change it to `const v9, 0x1`.
4. Save the file.

Effect: the first win satisfies the comparison and the flag path executes.

## 6. Patch technique: overwrite the counter register

**When to use:** The counter is copied into `v0` from the field right before the comparison, so replacing the copy bypasses the counter entirely.

1. Find the instruction that moves the counter field into `v0` (the `this.o` read).
2. Replace that move with a move of `v9` (the 1,000,000 constant) into `v0`, so the comparison sees the limit value rather than the live counter:

```
move v0, v9
```

3. Leave the `if-ne v0, v9, :cond_2` comparison untouched — it now passes.
4. Save the file.

## 7. Patch technique: run the real loop 1,000,000 times

**When to use:** Required for the fully decrypted flag. Preconditions: the transformation is applied once per win inside a loop; the loop is entered after the first win. Requires the app to survive 1,000,000 iterations (see §9).

1. In the smali of the game class, find the win/decryption loop: the label the loop body jumps back to, and the exit condition on `this.o` reaching 1,000,000.
2. Create the `:goto_6` loop label at the head of the loop body, and jump back into the body while the counter has not reached 1,000,000.
3. Keep the per-win transformation step inside the loop body so the state advances once per iteration.
4. Ensure the loop exit condition is checked before each iteration so the loop terminates exactly at 1,000,000 applications of the transformation.
5. Verify the resulting structure is a backward branch to `:goto_6` guarded by the counter check — a forward-only structure will not iterate.

## 8. Expected outcome and common misinterpretation

| Patch | Result |
|---|---|
| §4 invert branch | Flag path runs on first win, flag **not** fully decrypted — the per-win transformation did not run 1,000,000 times |
| §5 operand → 1 | Same as §4 |
| §6 `move v0, v9` | Same as §4 |
| §7 `:goto_6` loop | Full transformation applied 1,000,000 times → correct flag |

Do not report §4–§6 as a solved challenge: the visible flag string is only partially decrypted. The correct solution is the loop reconstruction (§7).

## 9. Rebuild, sign, and run

**When to use:** After any smali edit. Precondition: `apktool` build must succeed and the APK must be re-signed (the original signature is invalidated by modification).

1. Rebuild:

```
apktool b target-decoded -o target-patched-unsigned.apk
```

2. Create a debug keystore (skip if one exists):

```
keytool -genkeypair -v -keystore debug.keystore -alias debug -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname "CN=Debug,O=Debug,C=US"
```

3. Align and sign:

```
zipalign -f 4 target-patched-unsigned.apk target-patched-aligned.apk
apksigner sign --ks debug.keystore --ks-pass pass:android --out target-patched.apk target-patched-aligned.apk
```

4. Verify the signature:

```
apksigner verify --verbose target-patched.apk
```

5. Install and launch:

```
adb install -r target-patched.apk
adb shell am start -n <package>/<launcher-activity>
```

6. Trigger the first win through the normal UI flow, then watch the log stream for the flag output:

```
adb logcat | tee app-patched.log
```

7. If using Appetize.io for observation, it cannot install a locally patched APK — use it only for the unmodified baseline in §1.

## 10. Emulator vs. physical device

**When to use:** When the patched app appears to hang.

- A million-iteration loop is CPU-bound. Emulator CPU speed, watchdogs, and background service limits can make it look frozen. This is a property of the setup, not an inherent requirement of the technique.
- Prefer a physical device for the §7 loop patch. If constrained to an emulator, give the AVD more cores/RAM and keep the screen awake:

```
adb shell settings put global window_animation_scale 0
adb shell svc power stayon true
```

- Confirm the app is still alive while the loop runs:

```
adb shell pidof <package>
```

## 11. Rapid triage checklist

| Step | Command / check | Done when |
|---|---|---|
| Baseline behavior | emulator or Appetize.io | One win reachable |
| Decode | `apktool d` | `smali*/` present |
| Decompile | `jadx-gui` | Flag method `m()` located |
| Find gate | `rg "if-ne\|0xf4240" target-decoded/smali*` | Compare site identified |
| Patch | §4 / §5 / §6 / §7 | Branch or loop altered |
| Rebuild | `apktool b` | APK produced |
| Sign | `apksigner sign` | `apksigner verify` passes |
| Run | `adb install -r` + play one win | Flag decrypted (requires §7) |
