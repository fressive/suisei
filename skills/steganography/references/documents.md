## Triage: Identify the Container Before Probing

**When to use:** Any time a target file arrives as an attachment, upload artifact, or exfiltrated document and you must decide whether hidden data can exist inside it.

| Extension / magic | Container type | Primary tool | Secondary tool |
|---|---|---|---|
| `.pdf` (`%PDF-`) | PDF object/stream graph | `qpdf` | `pdfdetach`, `pdfinfo` |
| `.docx` / `.xlsx` / `.pptx` (`PK\x03\x04`) | OPC / ZIP package | `7z` | `unzip` |
| `.rtf` (`{\rtf`) | RTF control-word text | `unrtf` | `strings` |
| `.doc` / `.xls` / `.msi` (`\xd0\xcf\x11\xe0`) | OLE / CFB storage tree | `oledump.py` | `7z` |
| `.zip`, `.jar`, `.apk` | Plain ZIP | `7z` | `unzip` |

**Preconditions:** Poppler utilities (`pdfinfo`, `pdfdetach`), `qpdf`, and `7z` installed locally. `7z` handles ZIP, CFB, and many RTF-adjacent formats in one tool — verify with `7z l` before switching tools. Analysis should be performed on a copy; do not open untrusted documents in a GUI office suite on an operator workstation.

**Actions**

1. Confirm the real type before trusting the filename — extensions are attacker-controlled.
   ```
   file --mime-type file.bin
   ```
2. List the container contents without extraction.
   ```
   7z l file.docx
   ```
3. Extract into an isolated working directory, never over the original.
   ```
   7z x file.docx -oout
   ```
4. Record entry names, sizes, and timestamps; anomaly hunting starts here (see per-format sections).

## PDF: Expand and Enumerate the Object Graph

**When to use:** A PDF carries hidden payloads most often in embedded attachments, JavaScript actions, embedded files, or data appended past `%%EOF`. Object streams compress the raw objects so naive `strings` misses them.

**Preconditions:** `qpdf` ≥ 10 supports `--qdf` and `--object-streams=disable`. Poppler's `pdfdetach` requires Poppler ≥ 0.55. Read-only inspection of a possibly malicious file — keep the host isolated, since PDF parsers are a common exploit target.

**Actions**

1. Inventory metadata and page count.
   ```
   pdfinfo file.pdf
   ```
2. List embedded file attachments without extracting them.
   ```
   pdfdetach -list file.pdf
   ```
3. Extract every attachment to disk for separate triage.
   ```
   pdfdetach -saveall file.pdf
   ```
4. Normalize the document: QDF mode writes uncompressed streams and `--object-streams=disable` expands object streams into standalone objects. This is the difference between seeing the payload and not seeing it.
   ```
   qpdf --qdf --object-streams=disable file.pdf out.pdf
   ```
5. Grep the normalized output for suspicious constructs and payload markers.
   ```
   strings -a out.pdf | grep -Ei 'http|javascript|/JS|/AA|/Launch|/EmbeddedFile|/RichMedia'
   ```
6. Dump each JS-bearing object individually and inspect the action chain.
   ```
   qpdf --qdf --show-object=trailer file.pdf
   ```
7. Check for appended data after the final `%%EOF` (a classic container-smuggling spot).
   ```
   grep -abo '%%EOF' file.pdf | tail -1
   ```
8. Verify the rendered page images for visual injection (white-on-white text, hidden layers).
   ```
   pdftoppm -r 150 file.pdf page
   ```

| Indicator | Meaning | Where to look |
|---|---|---|
| `/EmbeddedFile` | Attached payload | `pdfdetach -list` |
| `/JavaScript` or `/JS` | Script action | expanded objects in `out.pdf` |
| `/OpenAction`, `/AA` | Auto-executed action | trailer / page object tree |
| `/RichMedia`, `/Flash` | Legacy embedded object | object inventory |
| Data after last `%%EOF` | Smuggled overlay | tail of raw file |

## Office OOXML: Walk the Relationship Graph

**When to use:** Any `.docx`/`.xlsx`/`.pptx` where a payload may be hidden in media, in custom XML parts, in external relationships, or in an OLE-embedded object that the ZIP itself contains.

**Preconditions:** Document must be treated as untrusted. `7z` (or `unzip`) available. Note that Word and Excel auto-fetch external relationship targets in some configurations — do not open extracted parts on a machine with network egress, or disable remote loading before any manual open.

**Actions**

1. Treat the file as a directory tree of XML parts plus assets.
   ```
   7z l file.docx
   ```
2. Extract to a working tree.
   ```
   7z x file.docx -oout
   ```
3. Enumerate relationship files — these map parts to each other and to external URIs.
   ```
   find out -path '*_rels*' -type f
   ```
4. Search all relationship files for off-package or remote targets.
   ```
   grep -rEo 'Target="[^"]+"[^>]*TargetMode="External"' out
   ```
5. Inspect the main body part for embedded objects and remote references.
   ```
   strings -a out/word/document.xml | grep -Ei 'oleObject|oleobjet|package|externalData|http|file://'
   ```
6. Inventory embedded media and hash it; a media file with no image magic is a payload.
   ```
   find out/word/media -type f -exec file --mime-type {} \;
   find out/word/media -type f -exec sha256sum {} \;
   ```
7. Locate custom XML parts and parts outside the expected folder layout — those are where hidden instructions or steganographic blobs usually sit.
   ```
   find out -name 'customXml' -o -name '*.bin' -o -name '*.dat' -o -path '*customUI*'
   ```
8. For spreadsheets, check for external links and macros-in-XLSM form.
   ```
   find out -path '*externalLink*' -o -name 'vbaProject.bin'
   ```
9. If a part is itself an OLE file, hand it to the CFB section below.

| Part | Suspect when |
|---|---|
| `word/media/*` | MIME type is not image/audio; no image magic bytes |
| `customXml/*` | Part is present but unreferenced by any `.rels` |
| `*/_rels/*.rels` | `TargetMode="External"` with `http`, `file`, or UNC path |
| `word/embeddings/*` | OLE container inside the package |
| `xl/externalLinks/*` | Present in a document that should be self-contained |

## RTF: Unfold Control Words and Groups

**When to use:** Legacy `.rtf` used to smuggle binary data — the format mixes ASCII control words with hex-encoded binary groups, so a payload can be invisible to a text viewer while a decoder recovers it exactly.

**Preconditions:** `unrtf` (UnRTF) for lossless text extraction; `oletools` (`rtfobj.py`) for object-level extraction. Legacy RTF predates current patching concerns but many enterprise scanners still mis-handle it — treat as hostile input.

**Actions**

1. Confirm RTF and view the raw control words.
   ```
   file file.rtf
   ```
2. Extract plain text to expose the readable surface.
   ```
   unrtf --text file.rtf > out.txt
   ```
3. Search for embedded object groups and hex payloads.
   ```
   grep -oE '\\objdata[0-9a-fA-F]*' file.rtf | head
   grep -oE '\\pict[^{]*' file.rtf | head
   ```
4. Extract embedded objects and deobfuscate hex groups.
   ```
   rtfobj.py file.rtf --output=rtf_objects
   ```
5. Look for a trailing hex group that decodes to a PE header.
   ```
   python3 -c "import re,sys;d=open(sys.argv[1],'rb').read();h=b''.join(re.findall(rb'\\\\data[0-9a-fA-F]*',d)) or b'';print(h[:16])" file.rtf
   ```

| Indicator | Meaning |
|---|---|
| `\objdata` | Hex-encoded embedded object payload |
| `\pict` | Inline image/graphics group |
| `\object` / `\objemb` | OLE object reference |
| `\dataN` groups | Binary blob, often the real payload |
| `\binN` | Raw binary stream in a group |

## OLE / Compound File Binary: Enumerate the Storage Tree

**When to use:** `.doc`, `.xls`, `.ppt`, `.msg`, `.msi`, or any embedded OLE object pulled out of a PDF/OOXML part. CFB exposes a file-system-like hierarchy of storages and streams, which means a payload can sit inside a stream that no viewer renders.

**Preconditions:** `oledump.py` from oletools (`pip install oletools`), or `7z` (CFB support) as a fallback. The Python path is preferred because it enumerates streams, decodes compression, and flags macros in one pass.

**Actions**

1. Confirm CFB magic.
   ```
   file file.doc
   ```
2. List the storage/stream hierarchy.
   ```
   oledump.py file.doc
   ```
3. Extract every stream to disk.
   ```
   oledump.py -s file.doc --dumps-dir=oledump_out
   ```
4. Stream each extracted object for macro code.
   ```
   olevba file.doc
   ```
5. Enumerate VBA modules, macros, and suspicious names.
   ```
   olevba --decode file.doc
   ```
6. Recover from streams that hide data in the OLE padding/slack area rather than in a named stream.
   ```
   python3 olefile.py -c "import olefile;o=olefile.OleFileIO('file.doc');print(o.listdir())"
   ```
7. Fall back to `7z` when `oledump.py` is unavailable.
   ```
   7z l file.doc
   7z x file.doc -oole_out
   ```
8. Hash and scan every extracted artifact with the local malware pipeline.
   ```
   find ole_out -type f -exec sha256sum {} \; -exec file --mime-type {} \;
   ```

| Indicator | Meaning |
|---|---|
| `VBA/` storage with `_VBA_PROJECT` | Macro container |
| `Macros/VBA` or `_VBA_PROJECT_CUR` | Current-format VBA project |
| `ObjectPool/` | Embedded OLE objects |
| `Package/` | Embedded package (delivery vector) |
| `\x01Ole10Native` | Native embedded payload |
| Anonymous streams | Named to hide content from casual inspection |

## Cross-Format Extraction and Triage Loop

**When to use:** After any of the formats above yields extracted artifacts, or when a single directory contains mixed-format documents.

**Preconditions:** `binwalk` for signature carving, `file`, `sha256sum`. Work on copies in an isolated analysis VM with no credentials and no egress; embedded payloads frequently rely on network fetches or user interaction.

**Actions**

1. Carve embedded files from the raw container regardless of format.
   ```
   binwalk -e -C carved file.pdf
   binwalk -e -C carved file.docx
   ```
2. Search the raw file for payload signatures that the container structure hid.
   ```
   binwalk file.bin | grep -Ei 'PNG|JPEG|Zip archive|MZ|ELF|PE'
   ```
3. Flag high-entropy blobs — a steganographic payload shows as a compressible-looking random region.
   ```
   binwalk --entropy file.bin
   ```
4. Extract printable strings with offset info for later correlation.
   ```
   strings -a -t x file.bin | head -100
   ```
5. Diff structure against a clean baseline of the same format to expose added or modified parts.
   ```
   7z l clean.docx > clean.list
   7z l sample.docx > sample.list
   diff clean.list sample.list
   ```
6. Record verdicts in a table so findings stay comparable across the engagement.

| # | Artifact | Source file | Container position | Hash | Verdict |
|---|---|---|---|---|---|
| 1 | | | | | |

**Rules of engagement:** extract only — never execute; keep the isolated analysis VM off the corporate network; hash every artifact before and after further processing; treat any embedded script as fully hostile.
