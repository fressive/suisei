# Reversing Android Native Libraries (.so)

Operational field playbook for static and dynamic analysis of JNI native libraries shipped inside Android APKs.

## Preflight: ABI and library acquisition

**When to use:** Before any reversing, you must have the exact `.so` for the ABI running on the target device and the DEX that declares the corresponding native methods.

**Preconditions:** `adb` with an authorized device (USB debugging enabled or `adb connect` to a rooted/emulator target). Root or `run-as` access to the app's data dir if the `.so` is not packaged in an APK.

| Step | Command | Note |
|---|---|---|
| 1. List installed APKs (base + splits) | `adb shell pm path com.example.app` | Each returned path must be pulled separately |
| 2. Pull base APK | `adb pull /data/app/.../base.apk` | Split APKs carry additional ABIs |
| 3. Pull split APKs | `adb pull /data/app/.../split_config.arm64_v8a.apk` | Match split name to device ABI |
| 4. Locate the library | `unzip -l base.apk 'lib/*/libfoo.so'` | Preserve the `lib/<abi>/` prefix when extracting |
| 5. Extract | `unzip base.apk 'lib/*/libfoo.so' -d extracted/` | Do not flatten the path |

**Critical precondition:** The library need not exist on disk under `run-as <pkg>/lib/`. When `android:extractNativeLibs="false"` (default for most modern apps), the loader maps the uncompressed `.so` directly from the APK. Absence of the file in the data dir is not evidence of absence in the app.

**Precondition:** Match the ABI to the device before attaching a debugger: `adb shell getprop ro.product.cpu.abilist`.

## ELF triage: headers, protections, and dynamic tags

**When to use:** First pass over any newly pulled `.so` — establishes architecture, packer hints, and mitigation posture before decompilation.

**Preconditions:** `binutils` (`readelf`), `file`. `readelf` from a host toolchain; no device needed.

```
file extracted/lib/arm64-v8a/libfoo.so
readelf -W -h extracted/lib/arm64-v8a/libfoo.so
readelf -W -l extracted/lib/arm64-v8a/libfoo.so
readelf -W -d extracted/lib/arm64-v8a/libfoo.so
```

| What to read | Where | Meaning |
|---|---|---|
| Class / machine | `-h` | 32 vs 64-bit, AArch64 vs ARM |
| `GNU_STACK` | `-l` | `RW` (no NX) vs `RW E` (NX enforced) |
| `GNU_RELRO` | `-l` | Partial vs full RELRO |
| `BIND_NOW` | `-d` | Full RELRO (immediate binding) |

**Note:** `readelf -h` shows only the ELF header — it reports neither NX nor RELRO. Those require the program headers (`-l`) and dynamic tags (`-d`).

## Map Java declarations to native entry points

**When to use:** To decide whether a JNI function is statically exported (`Java_*`) or dynamically registered (`RegisterNatives`).

**Preconditions:** DEX/Smali from the matching APK (use `apktool d` or `jadx`).

1. Search the decompiled Smali for `native ` method declarations.
2. Search for `System.loadLibrary(` and `System.load(` calls — capture the library name and load order.
3. List exported JNI symbols:

```
readelf -W --dyn-syms extracted/lib/arm64-v8a/libfoo.so | grep -E 'JNI_OnLoad|Java_'
```

**Capability limit:** `--dyn-syms` reveals only name-based `Java_...` exports and `JNI_OnLoad`. It **cannot** reveal a `RegisterNatives` call issued through the `JNIEnv` function table.

## Recovering static JNINativeMethod tables

**When to use:** Stripped library, no `Java_*` exports, but you need name → signature → function pointer bindings.

**Preconditions:** An ELF decompiler (Ghidra, IDA, Binary Ninja) able to load AArch64/ARM. `readelf` for relocations.

1. Locate the `JNINativeMethod` array in the decompiler. On 64-bit ELF each record is three aligned pointers: `name`, `signature`, `fnPtr`.
2. Confirm `name` and `signature` resolve to readable strings and `fnPtr` resolves into an executable segment.
3. If `fnPtr` appears to be zero or nonsense, inspect relocations before discarding:

```
readelf -Wr extracted/lib/arm64-v8a/libfoo.so
```

4. Apply `R_AARCH64_RELATIVE` relocation addends to the raw stored pointer values.
5. If section headers are absent (stripped/packed), scan the non-executable `PT_LOAD` ranges for the string-bearing region and translate candidate virtual addresses using the program headers.
6. Cross-match **both** method name and descriptor against the DEX `native` declarations found earlier.

**Caveat:** Identical name/signature pairs across different classes cannot be disambiguated by static table analysis alone — resolve ownership via `JNI_OnLoad` analysis or early runtime tracing.

**Caveat:** On ARM64 the `JNIEnv*` is a pointer to a function table, so indirect calls use table slots, not fixed offsets. Slots 169, 184, 170 correspond to `GetStringUTFChars`, `GetByteArrayElements`, `ReleaseStringUTFChars` — for example at offsets `0x548`, `0x5c0`, `0x550` on one build. Use the ABI pointer size; do not transplant these byte offsets into 32-bit ARM.

**Caveat:** A write through the pointer from `GetByteArrayElements` does not prove the Java array changed — the VM may hand back a copy. Confirm persistence by finding `ReleaseByteArrayElements` with an explicit write-back mode, or another explicit copy-back.

## Decompilation and call-graph work

**When to use:** After bindings are identified, to understand behavior, callers, strings, and imported APIs.

**Preconditions:** Ghidra/IDA/Binary Ninja with the correct ELF loader for the target architecture.

1. Load `extracted/lib/<abi>/libfoo.so`.
2. Run auto-analysis; allow the analyzer to complete.
3. Rename functions using the recovered JNI mapping (`Java_com_example_app_Foo_bar`, or the `fnPtr` target of a dynamic registration).
4. Apply signatures: the JNI signature from DEX (e.g. `(Ljava/lang/String;)V`) plus the `JNIEnv*` and jobject arguments.
5. Inspect xrefs to imported APIs (file, socket, crypto, `dlopen`) and to string references.
6. Cross-reference the ARM/AArch64 calling convention for the target.

## Dynamic instrumentation: recovering registration offsets

**When to use:** Stripped library, dynamically registered methods, you need an ASLR-stable offset for a target that is only known at runtime.

**Preconditions:** Frida installed on the host (`pip install frida-tools`), `frida-server` matching the device ABI running as root on the device, the app under test. USB or network transport to the device.

1. Write a hook script that intercepts ART's `RegisterNatives` implementation **before** the target library loads:

```
frida -U -f com.example.app -l register.js
```

2. In the hook, capture each `JNINativeMethod` record: method name, JNI signature, native function pointer.
3. Determine the containing module's runtime base in the same process (module list / `Process.enumerateModules()`).
4. Compute `offset = fnPtr - moduleBase`.
5. Apply that offset to the static ELF (`base + offset` in the load image) to locate the function in Ghidra/IDA without depending on the runtime address.

**Rationale:** Do not search for an exported `RegisterNatives` symbol — JNI dispatch does not normally route through a plain exported symbol.

## Runtime observation of loaded libraries

**When to use:** When static analysis yields nothing (packed code, self-modifying stubs, registration deferred past load time).

**Preconditions:** Rooted device or emulator; `frida-server` running.

1. List loaded modules in the target process:

```
frida -U -f com.example.app -l enumerate-modules.js
```

2. Confirm the target `.so` is mapped and note its runtime base and size.
3. Hook `System.loadLibrary` / `System.load` to capture load order and any library not present in the APK listing.
4. Hook `RegisterNatives` (see above) and also `JNI_OnLoad` return, since protected libraries may register methods only after the load call completes.
5. Dump the in-memory module image to compare with the on-disk file and expose unpacked code.

**Note:** A stripped symbol table is not evidence that a library has no native methods.

## Fast reference: commands

```
adb shell pm path com.example.app
adb pull /data/app/.../base.apk
unzip -l base.apk 'lib/*/libfoo.so'
unzip base.apk 'lib/*/libfoo.so' -d extracted/
adb shell getprop ro.product.cpu.abilist

file extracted/lib/arm64-v8a/libfoo.so
readelf -W -h  extracted/lib/arm64-v8a/libfoo.so
readelf -W -l  extracted/lib/arm64-v8a/libfoo.so
readelf -W -d  extracted/lib/arm64-v8a/libfoo.so
readelf -W --dyn-syms extracted/lib/arm64-v8a/libfoo.so | grep -E 'JNI_OnLoad|Java_'
readelf -Wr extracted/lib/arm64-v8a/libfoo.so

frida -U -f com.example.app -l register.js
```
