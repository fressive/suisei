## Tool selection at a glance

| Need | Tool | Host requirement | Output |
|---|---|---|---|
| Fast bulk Java/Kotlin review of an APK | Jadx | Any (Java 17+) | Decompiled `.java` + resources |
| GUI poking at a single APK | JD-Gui | Any (Java 11+) | Readable Java |
| LLM-driven triage over structured results | jadx-mcp plugin | jadx-gui 1.5.6, Java 17+, MCP client | MCP tool results |
| Second opinion on obfuscated/flattened code | CFR, Procyon, Krakatau | Any (JVM/Python) | Java source |
| Compare multiple engines in one pass | Bytecode Viewer | Any (JVM) | Side-by-side panes |
| Deep RE, native libs, anti-debug | GDA | **Windows only** | Java + native disassembly |
| Translate DEX → Java bytecode for JAR tooling | Enjarify | Any (Python) | `.jar` |
| Dump DEX of a running app | frida-DEXdump | Rooted device / emulator | `dump_*.dex` |
| Triage with only a phone in hand | androidReverse | Android device | Java/Smali/resources/so |
| Recover Flutter/Unity logic | Unflutter / il2cpp metadata dump | Android device + tooling | Dart / C# |

---

## Jadx

**When to use:** Default first pass on any APK or DEX — fastest way to read Java/Kotlin, resources, and the manifest, and the only one that exposes renaming to an automated client.

**Preconditions:** JRE 17 or newer on PATH; `jadx` on PATH or the binary from the release archive.

1. Decompile an APK into the current directory:

```
jadx app.apk
```

2. Decompile into a controlled output directory (recommended — always use `-d`):

```
jadx app.apk -d out/
```

3. Skip resources when you only need code (faster, less noise):

```
jadx app.apk -d out/ --no-res
```

4. Skip source when you only need resources/manifest:

```
jadx app.apk -d out/ --no-src
```

5. Enable deobfuscation and rename-friendly output for obfuscated apps:

```
jadx app.apk -d out/ --deobf
```

6. Pass a class filter to shrink output on large APKs:

```
jadx app.apk -d out/ --deobf --filter-classes "com.example.api.*"
```

7. Launch the GUI for interactive inspection:

```
jadx-gui app.apk
```

8. Export the deobfuscation mapping so later runs stay consistent:

```
jadx app.apk -d out/ --deobf --mappings-path out/mappings.txt
```

---

## jadx-mcp (AI-assisted static analysis)

**When to use:** You want an agent to interrogate a loaded APK as structured data instead of pasting decompiled text into a context window.

**Preconditions:** jadx-gui **1.5.6** exactly; JRE **17+**; an HTTP-capable MCP client (e.g. `claude` CLI); the plugin's fat JAR.

1. Install the plugin into jadx:

```
jadx plugins --install-jar jadx-mcp-0.1.0.jar
```

2. Open the target and start the server: **Plugins → jadx-mcp: Settings…**, keep the default bind `127.0.0.1:8090`.

3. Register the endpoint with the client:

```
claude mcp add --transport http jadx-mcp http://localhost:8090/mcp
```

4. Map the attack surface: call `status`, then `get_android_manifest`, `get_manifest_component`, `get_main_activity_class`, `get_strings`, and read selected resource files. Record exported components, deep links, hardcoded endpoints, and security-config flags.

5. Locate candidates: `search_classes`, `search_method_by_name`, `search_classes_by_keyword`. Fetch only the matching class/method source or Smali.

6. Disambiguate overloads by passing a signature fragment to the method tools.

7. Trace reachability with `xrefs_to_class`, `xrefs_to_method`, `xrefs_to_field`; pull method source at each hop to rebuild call paths and field-access flows.

8. Rename as you go: `rename_class`, `rename_method`, `rename_field`, `rename_package`, then reload and re-query.

9. Paginate with `offset` and `limit` (default 50, max 500). Avoid `get_main_application_classes_code` — it returns full sources and burns tokens.

**Hard constraint:** The server has **no authentication**. Keep it on `127.0.0.1`. Never bind `0.0.0.0`/LAN and never port-forward it — any connected client can exfiltrate loaded code and rewrite project aliases. `rename_variable` is session-local and is **not** persisted into saved `.jadx` metadata; `rename_*` on classes/methods/fields/packages are.

---

## JD-Gui

**When to use:** Point-and-click review of a single APK when you don't need batch scripting.

**Preconditions:** JRE installed; `jd-gui` launcher.

1. Run the launcher:

```
jd-gui
```

2. Open the target APK in the GUI and browse the package tree.

3. Use the embedded search across classes, methods, and strings to spot endpoints, keys, and crypto calls.

---

## GDA Android Reversing Tool

**When to use:** You need both Java and native (`.so`) analysis, plus anti-debug/anti-tamper checks — and you have a Windows machine.

**Preconditions:** **Windows only.** Install GDA and its JRE dependency.

1. Start GDA and load the APK via **File → Open**.

2. Review the DEX in the Java viewer.

3. Switch to the native view for `lib/*.so` — inspect JNI entry points, string decryption, and crypto routines.

4. Check the anti-analysis hooks (root/emulator/debugger detection) before running the app elsewhere.

---

## Bytecode Viewer

**When to use:** One APK, several decompilers at once — you need to see where engines disagree.

**Preconditions:** JRE installed; Bytecode-Viewer jar downloaded.

1. Launch it:

```
java -jar bytecode-viewer.jar
```

2. Load the APK (File → Open) and select the decompilers to run in parallel (Jadx, CFR, Procyon, Krakatau, Fernflower, JD-Core).

3. Compare the same class across engines; trust the engine whose reconstruction survives in the others.

---

## Enjarify

**When to use:** A Java toolchain (CFR, Procyon, Krakatau, Fernflower) is your only path — those engines do not read DEX.

**Preconditions:** Python 3 with `pip`; `enjarify` on PATH.

1. Translate the APK to Java bytecode:

```
enjarify app.apk
```

2. Feed the produced `.jar` to CFR/Procyon/Krakatau.

---

## CFR

**When to use:** Best readability on modern Java/Kotlin constructs; the usual second opinion when Jadx output looks wrong.

**Preconditions:** JRE 11+; `cfr.jar` downloaded.

1. Decompile a JAR (or the JAR produced by Enjarify):

```
java -jar ./cfr.jar "app.jar" --outputdir "output_directory"
```

2. Raise heap for large or multi-dex JARs:

```
java -Xmx4G -jar ./cfr.jar "app.jar" --outputdir "output_directory"
```

---

## Fernflower (Vineflower)

**When to use:** Analytical decompiler with good output on obfuscated/Kotlin-heavy code; also the engine many other tools embed.

**Preconditions:** Build from source (Maven/Gradle) or use the published fat JAR.

1. Decompile:

```
java -jar ./fernflower.jar "app.jar" "output_directory"
```

2. The result is a JAR of `.java` files — extract it:

```
unzip output_directory/*.jar -d output_directory/src
```

---

## Krakatau

**When to use:** Obfuscated apps, malformed bytecode, or third-party libraries where you need fine-grained control over the output.

**Preconditions:** Python 3; JDK installed for the standard-library path; `./Krakatau/decompile.py` present.

1. Decompile with an explicit standard-library path:

```
./Krakatau/decompile.py -out "output_directory" -skip -nauto -path "./jrt-extractor/rt.jar" "app.jar"
```

2. Read the resulting `.class`/`.j` files with a disassembler, or re-run a JVM decompiler over the output.

---

## Procyon

**When to use:** Clean, compact Java reconstruction when you want a fast readable pass without extra options.

**Preconditions:** JRE; `procyon` on PATH.

1. Decompile a JAR to a directory:

```
procyon -jar "app.jar" -o "output_directory"
```

---

## frida-DEXdump

**When to use:** Static obfuscation is resolved only at runtime — the real class names, decrypted strings, and unpacked code exist in memory, not in the APK on disk.

**Preconditions:** Rooted device or emulator (or a Frida-capable target); `frida-server` running; `frida` CLI and `frida-dexdump` installed.

1. Start the app under Frida:

```
frida -U -f com.example.app --no-pause
```

2. In the other shell, dump the DEX of the running process:

```
frida-dexdump -U
```

3. Collect `dump_*.dex` and feed it to Jadx:

```
jadx dump_*.dex -d out/
```

---

## androidReverse (on-device suite)

**When to use:** Triage with only an Android device — no ADB, no desktop, no workstation. Also the fastest route for customer-supplied APKs and mobile malware samples.

**Preconditions:** Android device (rooted for the deepest access); androidReverse release (release11 / v11) installed on device.

1. Extract the target: pull `.apk`, `.xapk`, or split `.apks` from installed packages or storage into the session.

2. Inspect Java/Kotlin, Smali, resources, and `lib/*.so` in the same session.

3. Compare the same class across engines — Jadx, Jadx Fallback, Jadx IR, CFR, Procyon, JD-Core, Krakatau, Vineflower. Read with Jadx/CFR/Procyon; switch to Krakatau or Jadx IR when obfuscation, malformed bytecode, Kotlin artifacts, lambdas, or flattened control flow make the reconstructed Java suspicious.

4. Decode the manifest and resources when normal viewers fail: the suite parses binary AXML and ARSC tables, recovering permissions, exported components, intent filters, deep links, feature flags, and URLs hidden in resources.

5. Pivot into native code when the logic is in JNI: use the embedded radare2 for pseudo-C, assembly, hex, CFGs, call graphs, and xrefs against the `.so` files.

6. Flutter apps: use the Unflutter path instead of Java decompilation. Unity apps: inspect the recovered il2cpp metadata rather than relying on Java output.

---

## Combined workflow for a single target APK

1. Copy the APK, hash it, and record package/version strings for later reporting:

```
sha256sum app.apk
```

2. Run `jadx app.apk -d out/ --deobf` for the broad read.
3. Confirm suspicious classes with a second engine: `java -jar ./cfr.jar out/classes.jar --outputdir cfr_out/` (build the jar with `zip -r classes.jar out/`).
4. Extract manifest facts: exported activities, deep links, `android:debuggable`, network security config, `usesCleartextTraffic`.
5. Grep the decompiled tree for hardcoded material:

```
rg -n -i "api[_-]?key|secret|password|bearer |https?://[^\"']+" out/sources
```

6. If the APK is packed or heavily obfuscated, capture memory with frida-DEXdump and re-run Jadx on the dump.
7. If JNI holds the real logic, open `lib/*.so` in GDA or the androidReverse radare2 view.
8. Record the exact tool versions used and keep the mappings file alongside the output for reproducibility.
