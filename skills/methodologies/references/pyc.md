# Recovering Python Source from Compiled Binaries

## Scope

Recover readable Python source (or bytecode assembly) from:

- PyInstaller one-file/one-folder executables (Windows `.exe`, Linux ELF)
- py2exe executables (Windows)
- Standalone `.pyc` files with damaged or missing headers
- Compiled `.pyo` / bytecode-only artifacts

Target is legitimate analysis of binaries you own or are authorized to test.

## When to use

Use this when a target ships as an opaque executable, when you need to recover an embedded configuration, key, URL, or C2 address from a Python binary, or when a `.pyc` is present but lacks a valid 16-byte header.

## Tool prerequisites

| Tool | Purpose | Install |
|---|---|---|
| `pyi-archive_viewer` | List/extract entries in a PyInstaller CArchive | Ships with `pyinstaller` |
| `pyinstxtractor.py` | Dump all embedded modules + `archive`/`PYZ` from a PyInstaller exe | Standalone script from the pyinstxtractor project; drop in the working dir |
| `uncompyle6` | Decompile Python 2.7 / 3.2–3.8 `.pyc` to source | `pip install uncompyle6` |
| `decompyle3` | Decompiler for Python 3.7+ bytecode | `pip install decompyle3` |
| `pycdc` | Partial decompiler covering newer bytecode (3.8–3.11+) | Build from source (`zrax/pycdc`) |
| `python-exe-unpacker` | All-in-one unpacker for PyInstaller/py2exe, ships YARA rules | Standalone project; run `python_exe_unpack.py` |

Verify the interpreter version that produced the bytecode before choosing a decompiler — that is the single most common failure cause.

---

## Extract the .pyc from a PyInstaller binary

**When to use**: Target is a PyInstaller-packaged executable and you want the raw bytecode for the main script or any embedded module.

**Preconditions**: PyInstaller-packaged file (verify with `pyi-archive_viewer` or by checking for the `MEI` magic / `PYZ` archive). Write access to the working directory.

1. Confirm it is a PyInstaller archive and list its contents:

```bash
pyi-archive_viewer target.exe
```

Output lists entries as tuples `(offset, length, uncompressed_length, compress_flag, typecode, name)`. Typecode `m` = module, `s` = script.

2. Extract one entry. Inside the viewer, use the `X` command, then give it the numeric index of the entry and the output filename:

```
? X 15
to filename? /tmp/target_module.pyc
```

3. Alternatively dump everything at once with pyinstxtractor, which recreates the archive tree in the current directory:

```bash
python pyinstxtractor.py target.exe
```

4. Results land in `target.exe_extracted/`: the entrypoint `.pyc`, `PYZ-00.pyz`, and any bundled data files.

5. Decompile each extracted `.pyc` (see next section).

---

## Decompile a .pyc to Python source

**When to use**: You already hold a `.pyc` (extracted or standalone) and want readable source.

**Preconditions**: The file **must** have the `.pyc` extension — `uncompyle6` rejects other extensions. The bytecode version must match the decompiler's supported range.

1. Verify the magic header and the interpreter version:

```bash
hexdump -C module.pyc | head -2
```

2. Decompile:

```bash
uncompyle6 module.pyc > decompiled.py
```

3. If the decompiler reports it does not support the magic number, switch decompiler:
   - Python 3.8–3.11 → `pycdc module.pyc > decompiled.py`
   - Python 3.7+ → `decompyle3 module.pyc > decompiled.py`
   - Python 2.7 → `uncompyle6` remains the right choice

4. Confirm output is not empty/garbage; `uncompyle6` prints `Unsupported opcode` or partial output when the version mismatches.

---

## Repair a missing or wrong magic header

**When to use**: `uncompyle6` aborts with `Unknown magic number 227`, or raises `ImportError: File name: '.../archive.cpython-35.pyc' doesn't exist` when a bytecode file has no header bytes.

**Preconditions**: You know (or will brute-force) the Python version that produced the bytecode. A `.pyc` header is exactly 16 bytes: 4-byte magic + 12 bytes (flags / timestamp / source size).

1. Get the magic number for the target version using an interpreter of that version:

```bash
python3.8 -c "import importlib.util,binascii;print(binascii.hexlify(importlib.util.MAGIC_NUMBER))"
```

On Python 3.8 the classic accessor also works:

```
>>> import imp
>>> imp.get_magic().hex()
'550d0d0a'
```

2. Read the magic bytes **as emitted by the interpreter** (`55 0d 0d 0a` for 3.8) and construct the header:
   - 4 bytes: magic
   - 12 bytes: zeros (timestamp-based header)

3. Prepend the header to the stripped file:

```bash
printf '\x55\x0d\x0d\x0a' > header.bin
head -c 12 /dev/zero >> header.bin
cat header.bin stripped.pyc > fixed.pyc
```

4. Confirm the result — a repaired Python 3.8 file starts like this:

```
hexdump -C fixed.pyc | head
0000000 0d55 0a0d 0000 0000 0000 0000 0000 0000
0000010 00e3 0000 0000 0000 0000 0000 0000 0000
```

5. Retry the decompiler:

```bash
uncompyle6 fixed.pyc > decompiled.py
```

6. If decompilation still fails with generic errors such as `co_code should be one of the types (str, bytes, list, tuple)` or `is type NoneType`, the magic number is still wrong. Recompute it for other candidate versions (3.5–3.11) and repeat from step 2.

---

## Batch unpack with python-exe-unpacker

**When to use**: You have many samples, or want a single pass that both unpacks and decompiles, including YARA-based identification of the packer.

**Preconditions**: `python-exe-unpacker` and its `yara-python` dependency installed; write access to the output directory.

1. Unpack and decompile in one step:

```bash
python python_exe_unpack.py target.exe
```

2. Force magic-byte prepending when the unpacked bytecode has no header:

```bash
python python_exe_unpack.py -p unpacked/target.exe/archive
```

```
[*] On Python 2.7
[+] Magic bytes are already appended.
[+] Successfully decompiled.
```

3. Use the bundled YARA rules standalone to triage a directory of samples and separate PyInstaller from py2exe builds:

```bash
yara python_exe_rules.yar ./samples/
```

---

## Disassemble the bytecode as a fallback

**When to use**: Decompilation produces broken or empty source, or the bytecode version is newer than any available decompiler.

**Preconditions**: An interpreter matching the bytecode version. Python 2 bytecode needs a Python 2 interpreter.

1. Load the code object and dump its disassembly (Python 3):

```bash
python3 -c "import dis,marshal,sys;f=open('module.pyc','rb');f.read(16);dis.dis(marshal.load(f))"
```

2. For Python 2 bytecode:

```bash
python2 -c "import dis,marshal,sys;f=open('module.pyc','rb');f.read(8);dis.dis(marshal.load(f))"
```

3. Extract embedded string constants — a fast win for pulling URLs, keys, and paths:

```bash
python3 -c "
import marshal
f=open('module.pyc','rb'); f.read(16); co=marshal.load(f)
def walk(c):
    for k in c.co_consts:
        if isinstance(k,str): print(k)
        elif hasattr(k,'co_consts'): walk(k)
walk(co)" | sort -u
```

4. On a PyInstaller binary, the same constants can be harvested straight from the extracted `PYZ-00.pyz` entries before decompiling.

---

## Quick reference: magic numbers by version

| Version | Magic (hex) |
|---|---|
| 3.5 | `6f0d0d0a` |
| 3.6 | `c30d0d0a` |
| 3.7 | `330d0d0a` |
| 3.8 | `550d0d0a` |
| 3.9 | `610d0d0a` |
| 3.10 | `6f0d0d0a` |
| 3.11 | `a70d0d0a` |

Read the low 2 bytes of any `.pyc` to get the magic: `xxd -l 4 file.pyc`. Note that the value printed by `imp.get_magic().hex()` is the little-endian representation — `550d0d0a` on disk appears as `0d55 0a0d` in a hexdump.

---

## Troubleshooting table

| Symptom | Cause | Fix |
|---|---|---|
| `Unknown magic number NNN` | Header missing or wrong version | Prepend correct 4-byte magic + 12 zero bytes |
| `ImportError: File name '.../archive.cpython-35.pyc' doesn't exist` | Unpacker emitted headerless bytecode | Re-run with the prepend option |
| `co_code should be one of the types (str, bytes, list, tuple)` | Wrong magic / mismatched decompiler | Recompute magic, try another decompiler version |
| `Unsupported opcode` | Decompiler older than the bytecode | Use `pycdc` or `decompyle3` |
| `uncompyle6` refuses the file | Extension is not `.pyc` | Rename to `.pyc` |
| Empty or truncated output from `pyinstxtractor` | Wrong extraction offset / truncated binary | Re-download sample; verify archive integrity |
