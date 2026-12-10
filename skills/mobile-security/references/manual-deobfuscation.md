# Android Manual De-obfuscation — Field Playbook

## Triage: Identifying the Obfuscation Layer

**When to use:** Immediately after obtaining an APK that resists plain decompilation, before choosing any recovery tool.

1. Confirm the APK is a real ZIP and enumerate members before extracting. Reject absolute paths, paths normalizing outside the output dir, and file/directory collisions.
2. Look for these container-level fingerprints (sample installs but JADX/Apktool/unzip fail):
   - Mismatched local-file vs central-directory metadata.
   - Fake encryption flag set.
   - Unsupported compression method IDs.
   - Collision such as `classes.dex` alongside `classes.dex/`.
   - Malformed/duplicated AXML string-pool offsets; invalid AXML chunk or attribute sizes.
   - Asset names containing control or non-ASCII characters.
3. Look for code-level indicators:
   - Scrambled/absent string literals in Java or Android resources.
   - Binary blobs in `assets/` or `DexClassLoader` calls → unpacking / dynamic loading.
   - Native libraries with unidentifiable JNI exports → native obfuscation.
4. Inspect the APK for one abnormally large JNI export plus a high-entropy, extensionless `assets/` blob → staged loader (Java stub + stripped JNI + encrypted asset).

```
unzip -l target.apk
apksigner verify --verbose --print-certs target.apk
sha256sum target.apk
```

## Normalizing a Hostile APK Container (MalFixer)

**When to use:** APK installs on device but JADX/Apktool/standard ZIP tools fail on ZIP records, binary `AndroidManifest.xml`, `resources.arsc`, DEX metadata, or asset names.

1. Hash and preserve the original; treat any repaired APK as a derived artifact.
2. Clone MalFixer and run it on the original to produce a separate normalized APK.
3. Decompile the normalized copy.
4. Do **not** use `--resign` for static analysis — it replaces the original certificate. Only use it when a repaired copy must be installed in an isolated environment.
5. Compare member list and hashes between original and normalized APK before continuing.

```
git clone https://github.com/Cleafy/Malfixer
cd Malfixer
python3 malfixer.py suspicious.apk -l DEBUG --output-dir recovered/
jadx -d jadx-out recovered/suspicious-fixed.apk
```

## DEX Metadata Repair (Packer-Tampered Tables)

**When to use:** A DEX parser error occurs and you must decide whether bytecode is encrypted or the metadata is lying.

1. Do not assume encryption from a parse error. Validate header and `map_list` against actual layout:
   - Section sizes must fit inside `file_size`.
   - Fixed-width tables must be aligned.
   - Indexes must stay within their target tables.
   - `string_data`, `class_data`, and `code_item` references must decode consistently.
2. Recognize packer behavior: swapped `map` type labels, or table entries pointing at valid-but-wrong data so the disassembler follows attacker metadata.
3. Apply repairs on a disposable copy:
   - Rebuild incorrect map entries from structurally valid candidate sections rather than trusting the declared type/offset pair.
   - Replace a junk `code_item.debug_info_off` with `0` (`0` explicitly means no debug info).
   - Parse only through the DEX header's declared `file_size`, but carve any trailing overlay separately; triage invalid references in unreachable methods apart from reachable code.
4. After patching offsets or instructions, update `file_size`/`map` values, then recompute the DEX SHA-1 signature and Adler-32 checksum before reopening in strict tools.

## Targeted Dalvik String Decryption with DaliVM

**When to use:** You need runtime-only values (decrypted strings, config) recovered statically without booting Android, and the decryptor is a well-defined method.

**Preconditions:** Python environment; target method reachable by Dalvik signature; method depends only on mockable APIs.

1. Select the target method by Dalvik signature `Lpkg/Class;->method(Args)Ret`, e.g. `Lutil/Crypto;->decrypt(Ljava/lang/String;)Ljava/lang/String;` or `LMyClass;->compute(II)I`.
2. Enumerate call sites across multi-DEX (`classes*.dex`); reconstruct arguments via backward data-flow tracing, forward lookup, and partial execution where needed.
3. Emulate the method: 120+ opcodes covered across const/array/control/field/invoke, with class-init handling.
4. Bypass runtime dependencies using built-in mocks for Android APIs (`Context`, `PackageManager`, `Signature`, reflection, system services) and hooks for Java stdlib (`String`/`StringBuilder`/`Integer`/`Math`/`Arrays`/`List`/`Iterator`).
5. If execution stalls, enable opcode-level tracing to watch PC/register changes and extend opcode handlers.

```
# Emulate a decryptor and dump all returns
python emulate.py app.apk "Lcom/example/Decryptor;->decrypt"

# Verbose, debug trace, and limit outputs
python emulate.py app.apk "Lcom/example/Decryptor;->decrypt" -v --debug --limit 10
```

## Native String Oracle Reversal (Stripped JNI Library)

**When to use:** Java strings are all calls like `nativeGetStr(int)`, and the library is stripped.

1. Enumerate the integer call sites of the single JNI routine.
2. Identify the cipher from static constants: the fixed AES S-box and Rcon tables indicate AES; a nonce/counter block plus an incrementing counter distinguishes CTR-like use from ECB/CBC.
3. Preserve the exact counter layout and endianness when reimplementing the routine.
4. Iterate all valid indexes to recover configuration, asset names, permission strings, and payload parameters in bulk.
5. Validate recovered plaintext independently rather than trusting a successful decrypt.

```
readelf -S libnative.so
strings -a libnative.so | head -100
```

## OLLVM-Style Native XOR String Recovery

**When to use:** A native library decrypts strings byte-by-byte in a one-time init block, so plaintext exists only in process memory.

1. In Ghidra, raise the decompiler timeout if a single JNI function is tens of kilobytes and fails to decompile.
2. Parse assignments of the form `DAT_xxxx ^= 0xNN` from the decompiler output into an address → XOR key map.
3. Apply that map to the corresponding bytes from the ELF `.data` / `.rodata` section using Python, LIEF, or raw `readelf` offsets.
4. Triage recovered strings for asset names, class names, JNI signatures, crypto primitives, and backend URLs.

```
if (init_done == 0) {
DAT_00142f50 ^= 0xd7;
DAT_00142f51 ^= 0xb4;
DAT_00142f52 ^= 0xa6;
init_done = 1;
}
```

## Filename-Derived AES Asset Decryptor Rebuild

**When to use:** Recovered native strings expose an asset name, `SHA-1`, `SHA-256`, and `AES/CBC/PKCS5Padding` — enough to rebuild the decryptor offline.

1. Collect the derivation constants (asset name, KDF primitives, mode, padding) from native strings or adjacent literals.
2. Reimplement the decryptor and validate the plaintext by file magic.
3. Test seeds derived from asset names, parent folder names, or adjacent literals when the first choice fails.
4. If plaintext starts with `PK\x03\x04`, treat it as a ZIP container and inspect every entry before focusing on a single `classes.dex`.
5. Reuse the same derivation pattern against nested assets — packers frequently keep the same KDF across stages.

```
from Crypto.Cipher import AES
import hashlib
ct = open('asset.bin','rb').read()
seed = b'asset_name2'
key = hashlib.sha1(seed).digest()[:16]
iv = hashlib.sha256(seed).digest()[:16]
pt = AES.new(key, AES.MODE_CBC, iv).decrypt(ct)
pt = pt[:-pt[-1]]
open('stage2.bin','wb').write(pt)
```

## Staged Payload Validation

**When to use:** A decrypted blob may be the next-stage APK; verify before executing.

1. Check whether an adjacent asset manifest already names the opaque blob and supplies its key, IV, expected hash, and payload path. If the blob header also carries an IV, compare it with the manifest before decoding offline.
2. If the plaintext is a ZIP containing a child APK, compare the manifest hash with the extracted APK — not the ZIP wrapper.
3. Inspect the child's signer separately from the loader's.

```
file stage2.bin
unzip -t stage2.bin
apksigner verify --verbose --print-certs stage2.bin
```

## DPT-Shell Method Body Reconstruction

**When to use:** The APK shows a `ProxyApplication`/`JniBridge` stub, `assets/OoooooOooo`, and a native loader under `assets/vwwwwwvwww/` per ABI.

**Fingerprints:** small `ProxyApplication` / `JniBridge` stub, `assets/OoooooOooo`, native loader under `assets/vwwwwwvwww/` for each ABI.

1. Repair deceptive DEX table offsets before resolving method indexes; otherwise valid code-store records map to the wrong methods.
2. Parse the external code store as little-endian records:

```
u16 version
u16 dex_count
u32 dex_section_offset[dex_count]
for each DEX section:
u16 method_count
repeat method_count times:
u32 method_idx
u32 instruction_size_bytes
u8 instructions[instruction_size_bytes]
```

3. For each DEX section, use `method_idx` as an index into that file's `method_ids`, locate the method's `code_item`, and restore its `insns[]` bytes.
4. Keep unit conventions straight: `code_item.insns_size` counts 16-bit code units, whereas the external store records a byte length.
5. Validate every offset/length against the store boundary, then regenerate the DEX signature/checksum after patching.

## StringFog and Similar DEX String Obfuscators

**When to use:** JADX shows many Base64-looking constants plus a helper like `StringFogImpl.decrypt(String)`.

1. Extract the key from the helper implementation.
2. Replay the transform over all candidate strings. A common variant is Base64 decode + repeating-key XOR.
3. Triage recovered plaintext for Firebase paths, Telegram bot logic, phishing URLs, WebView resources, and operator config.

```
import base64
def sf(s):
key = b'UTF-8'
ct = base64.b64decode(s)
return bytes(c ^ key[i % len(key)] for i, c in enumerate(ct)).decode()
```

## PNG as a Code/Payload Carrier

**When to use:** Nominal image resources may hide another code stream.

1. Concatenate IDAT chunks in file order and decompress the zlib stream.
2. Compare expected scanline length against actual output.
3. Unexplained trailing data or additional streams indicate a second carrier — extract and analyze separately.

```
python3 -c "import zlib,struct,sys;d=open(sys.argv[1],'rb').read();print(len(d))" image.png
```

## Split APKs, Loaders, and Web Assets as One Chain

**When to use:** After decrypting a staged container, before concluding the app's behavior.

1. Inspect `bootstrap.dex` / `installer.dex` / `payload_split*.apk` / HTML assets together, not in isolation.
2. Expect `DexClassLoader` or equivalent runtime assembly logic even when each split APK looks incomplete alone.
3. Check native code and phishing WebView assets for separate backend URLs — payment-theft infrastructure is often distinct from RAT C2.
4. Search config files for subscription timestamps, HMAC/signature fields, wallet addresses, and miner toggles; MaaS builders often hide monetization logic in JSON rather than code.

```
unzip -l recovered.apk | grep -E 'dex|assets|payload|bootstrap'
```

## LLM-Assisted De-obfuscation (Androidmeda)

**When to use:** Heavily obfuscated Java where manual renaming and control-flow recovery is the bottleneck. Requires an LLM provider (remote API key or local Ollama).

1. Install Androidmeda and its dependencies.
2. Decompile the target APK with jadx (or any decompiler) and keep only the source directory containing the `.java` files.
3. Trim `input_dir/` to only the application packages you want — this massively reduces runtime and LLM cost.
4. Run with either a remote provider or a local Ollama backend.
5. Read `out/vuln_report.json` (JSON array with `file`, `line`, `issue`, `severity`) and the mirrored de-obfuscated package tree.
6. Always manually review the vulnerability report — LLM hallucination produces both false positives and false negatives.

```
git clone https://github.com/In3tinct/Androidmeda
cd Androidmeda
pip3 install -r requirements.txt

jadx -d input_dir/ target.apk
```

```
export OPENAI_API_KEY=
python3 androidmeda.py \
--llm_provider google \
--llm_model gemini-1.5-flash \
--source_dir input_dir/ \
--output_dir out/ \
--save_code true
```

```
python3 androidmeda.py \
--llm_provider ollama \
--llm_model llama3.2 \
--source_dir input_dir/ \
--output_dir out/ \
--save_code true
```

**Troubleshooting table**

| Symptom | Cause | Action |
|---|---|---|
| Class skipped | Unparsable method | Isolate the package or update the parser regex |
| Slow run / high token usage | Whole decompile passed in | Point `--source_dir` at specific app packages |
| False findings in report | LLM hallucination | Manually verify each hit against source |

## Strategy Selection: Static vs Dynamic

**When to use:** Choosing an approach before committing to a toolchain.

| Situation | Approach | Outcome |
|---|---|---|
| Encrypted strings / code decrypted only at runtime | Dynamic analysis in a controlled environment | Capture values at the moment of decryption |
| Unknown obfuscation family | Dynamic observation of behavior | Identify packers, code virtualization, dynamic code generation |
| Hidden conditional code paths | Dynamic execution coverage | Observe all paths, including conditionally executed ones |
| Algorithm understood enough to execute | Port the de-obfuscation routine to Java and run it against target elements | Reversed output without full algorithm comprehension |
| Algorithm understood enough to script | Translate to Python | Execution fidelity over full understanding |

## Recovery Order Cheat Sheet

| Order | Step | Tool |
|---|---|---|
| 1 | Hash + member listing, path validation | `sha256sum`, `unzip -l` |
| 2 | Container normalization | MalFixer |
| 3 | DEX metadata repair (offsets, `map`, `debug_info_off`, checksum) | custom script |
| 4 | Decompile | jadx |
| 5 | Native string recovery (XOR init blocks, AES oracles) | Ghidra, readelf, Python |
| 6 | Offline asset decryption | Python + pycryptodome |
| 7 | Staged payload validation | `file`, `unzip -t`, `apksigner` |
| 8 | DPT-Shell / dynamic loader reconstruction | custom parser over code store |
| 9 | DEX string decryptors (StringFog, DaliVM) | Python / DaliVM |
| 10 | Bulk renaming + control-flow flattening + static scan | Androidmeda |
| 11 | Full payload-chain review (splits, assets, config) | jadx + asset inspection |
