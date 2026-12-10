# PDF File Analysis Field Playbook

## Static Triage of Unknown PDF

**When to use:** Any `.pdf` received from an untrusted source, extracted from an archive, or served from an unknown origin, before opening it in a desktop viewer.

Preconditions: a POSIX shell, `qpdf` and `pdfcpu` on `PATH` (or the binaries copied to the analysis host), and Didier Stevens' `pdfid.py` / `pdf-parser.py` on `PATH`. Work on a copy, never the original.

1. Hash the file and record the first bytes.
   ```bash
   sha256sum suspicious.pdf
   head -c 8 suspicious.pdf | xxd
   ```
   Expected magic for a real PDF: `25 50 44 46` (`%PDF`).
2. Run the keyword scanner for a fast verdict.
   ```bash
   pdfid.py suspicious.pdf
   ```
3. Read the report: count of `/OpenAction`, `/AA`, `/JS`, `/Launch`, `/EmbeddedFile`, and encryption status. Any nonzero `/JS` or `/EmbeddedFile` count is triage-positive.
4. Generate the full object/stream report for record-keeping.
   ```bash
   pdf-parser.py -a suspicious.pdf
   ```
5. Save all output for the case file before touching the file.

| Verdict | Signal | Action |
|---|---|---|
| Malicious | `/JS` + `/OpenAction`, or `/Launch`/`/SubmitForm`/`/URI` with executable strings | Escalate to deep analysis |
| Suspicious | `/EmbeddedFile` with EXE/DLL/OLE extension, `/RichMedia`, `/3D` | Extract attachments, sandbox |
| Clean-ish | Only `/Producer`, `/Creator`, no active objects | Still validate structure (polyglot check) |
| Encrypted | `pdfid.py` reports encryption | Decrypt before further tooling |

## Locating Hidden Content

**When to use:** A PDF shows a credential, invoice, or instruction that the user claims never appeared, or a file looks far larger than its rendered content justifies.

Preconditions: `qpdf` installed. This is a read-only structural pass; do not open in a viewer yet.

1. Expand the object graph into uncompressed QDF form so streams are readable.
   ```bash
   qpdf --qdf --object-streams=disable suspicious.pdf expanded.pdf
   ```
2. Compare byte sizes — a large gap between raw and expanded size means compressed or hidden payload streams.
   ```bash
   ls -l suspicious.pdf expanded.pdf
   ```
3. Enumerate every incremental generation; multiple `%%EOF` markers or a large `/Prev` offset means content was appended after the original, often after signing.
   ```bash
   grep -a -c '%%EOF' suspicious.pdf
   grep -a -o '/Prev [0-9]*' suspicious.pdf
   ```
4. Extract XMP metadata and the document info dictionary; anomalies there (author, producer, creation date mismatch, embedded thumbnails) indicate tampering.
   ```bash
   qpdf --show-object=trailer suspicious.pdf
   qpdf --json --json-key=info suspicious.pdf
   ```
5. Check for text drawn in background colour, or content covered by an image layer. Uncompress streams and read the colour operators.
   ```bash
   qpdf --qdf --object-streams=disable suspicious.pdf expanded.pdf
   grep -a -n -E '1 1 1 (rg|RG)|[0-9.]+ [0-9.]+ [0-9.]+ rg' expanded.pdf
   ```
6. Diff the rendered page images against extracted raw images to spot visible-hidden overlap.
   ```bash
   pdfimages -all suspicious.pdf extracted-
   ```
7. List annotations and non-displayed comments; comments are invisible by default in most viewers.
   ```bash
   grep -a -n '/Annots\|/Popup\|/Subtype /Text' expanded.pdf
   ```
8. Confirm whether a signature covers the whole file; an incremental update appended after the signature leaves the original signature valid while the visible content differs.
   ```bash
   qpdf --check suspicious.pdf
   ```

## Hunting Auto-Execution Objects

**When to use:** Before rendering or opening a PDF in any interactive viewer on a production workstation.

1. Treat the following PDF keys as the search vocabulary: `/OpenAction`, `/AA`, `/JS`, `/JavaScript`, `/Launch`, `/SubmitForm`, `/URI`, `/GoToE`, `/RichMedia`, `/Flash`, `/3D`, `/EmbeddedFile`, `/Filespec`, `/ObjStm`, `/XFA`, `/AcroForm`.
2. Search the decompressed file for those keys.
   ```bash
   grep -a -n -E '/OpenAction|/AA|/JS\b|/Launch|/SubmitForm|/GoToE|/RichMedia|/EmbeddedFile|/XFA' expanded.pdf
   ```
3. Co-occurrence with executable or scripting strings is the escalation trigger — hunt for `powershell`, `cmd.exe`, `calc.exe`, `base64`, `http://`, `https://`, `.exe`, `.dll`.
   ```bash
   grep -a -n -i -E 'powershell|cmd\.exe|calc\.exe|base64|\.exe|\.dll|https?://' expanded.pdf
   ```
4. Extract and pretty-print any JavaScript for review.
   ```bash
   pdf-parser.py -search "/JS" -raw suspicious.pdf | js-beautify -
   ```
5. Check `/ObjStm` object streams — compressed object streams can hide the above keys from naive string scans; always repeat step 2 on the QDF output.
6. Check `/AcroForm` and `/XFA` for embedded payloads and for forms that submit to an external URL.

| Key | Behaviour on open/interact |
|---|---|
| `/OpenAction` | Runs automatically when the document opens |
| `/AA` | Runs on a named event (open, close, page enter, focus) |
| `/JS`, `/JavaScript` | Script execution; often obfuscated or split across objects |
| `/Launch` | Launches an external process |
| `/SubmitForm`, `/URI`, `/GoToE` | Sends data out or opens a remote target |
| `/EmbeddedFile` | Carries an attachment (EXE, DLL, OLE, JS) |
| `/RichMedia`, `/Flash`, `/3D` | Multimedia container that can host a payload |

## Decrypting Password-Protected PDFs

**When to use:** The target PDF is encrypted and downstream tooling refuses to parse it. Requires the password (user-supplied or recovered) — no tool bypasses a strong user password.

1. Confirm encryption and attempt the known password.
   ```bash
   pdfid.py suspicious.pdf
   ```
2. Decrypt into a new file; the output loses all active content restrictions only if the original had none.
   ```bash
   qpdf --password='secret' --decrypt suspicious.pdf clean.pdf
   ```
3. Verify the decrypted file is no longer encrypted and that the page count is unchanged.
   ```bash
   pdfid.py clean.pdf
   pdfinfo clean.pdf
   ```
4. Validate structure with a Go verifier.
   ```bash
   pdfcpu validate -mode strict clean.pdf
   ```
5. For password recovery, brute-force the user password offline against the stored hash with a dedicated cracker (`hashcat` mode 10500/10600 for PDF, `pdf2john.py` to extract the hash). This only works when the encryption uses a recoverable key length (RC4 40/128-bit, or an owner password that is also the user password) — modern AES-256 (PDF 2.0) resists this.
   ```bash
   python3 pdf2john.py suspicious.pdf > hash.txt
   hashcat -m 10500 hash.txt /usr/share/wordlists/rockyou.txt
   ```
6. A recovered password still needs separate verification against the account whose privileges matter before any further action.

## Extracting Embedded Objects

**When to use:** A PDF contains attachments, OLE objects, or multimedia you need to inspect in isolation, or you need to prove a payload exists independently of any viewer.

1. List embedded files with qpdf's JSON output.
   ```bash
   qpdf --json --json-key=embeddedfiles suspicious.pdf
   ```
2. Extract by object number.
   ```bash
   qpdf --show-object=N --filtered-stream-data suspicious.pdf > payload.bin
   ```
3. Or use PeepPDF for batch extraction.
   ```bash
   peepdf "open suspicious.pdf" "objects embeddedfile" "extract 15 16 17" -o dumps/
   ```
4. Or use pdfcpu's extraction.
   ```bash
   pdfcpu attachments list suspicious.pdf
   pdfcpu attachments extract suspicious.pdf dumps/
   ```
5. Hash every extracted object and classify by type.
   ```bash
   file dumps/*
   sha256sum dumps/* > dumps/SHA256SUMS
   ```
6. Run the same static-triage pipeline on each extracted object (EXE/OLE/DLL → separate malware triage; HTML/JS → treat as web content).

## Detecting Polyglot and Shadow-Update Attacks

**When to use:** A PDF opens in a non-PDF application (Word, Outlook) or renders content that differs from what a validator reports. Requires both `qpdf` and an MHT-aware scanner (`olevba`, or `file`).

1. Confirm the file is simultaneously a PDF and something else.
   ```bash
   head -c 8 suspicious.pdf | xxd
   file suspicious.pdf
   ```
2. Look for the MalDoc pattern: PDF magic at offset 0 plus an appended MHT/Word container with VBA macros. Search for MHT markers and OLE/VBA indicators.
   ```bash
   grep -a -n -E 'Content-Type: multipart/related|MIME-Version|From:' suspicious.pdf
   ```
3. Check for OLE compound-file magic and extract it.
   ```bash
   grep -a -b -o $'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1' suspicious.pdf
   binwalk suspicious.pdf
   binwalk -e --run-as=root suspicious.pdf
   ```
4. Run the OLE macro scanner on anything extracted.
   ```bash
   olevba extracted.doc
   ```
5. Shadow-attack check on signed documents: enumerate incremental updates and compare the catalog between generations.
   ```bash
   grep -a -c '%%EOF' suspicious.pdf
   grep -a -n '/Root' suspicious.pdf
   ```
6. Confirm the signature scope — a valid signature over revision 1 does not cover a later incremental update.
   ```bash
   qpdf --check suspicious.pdf
   ```
7. Render both revisions offline and compare images to prove content substitution.
   ```bash
   pdfimages -all suspicious.pdf extracted-
   ```

## Recent Exploits Against PDF Viewers

**When to use:** Choosing what to test on an unpatched viewer, or assessing exposure of an installed Acrobat/Reader build.

Preconditions: the exact product and version string. A step that only works on an unpatched build is worthless without it.

1. Identify the reader version installed on the target host.
   ```bash
   dpkg -l | grep -i -E 'acroread|foxit|adobe'
   ```
2. Check it against the relevant bulletin. CVE-2024-30284 (Acrobat/Reader use-after-free, Adobe severity critical, arbitrary code execution) was fixed in APSB24-29, published 2024-05-14. If the build predates that bulletin, it is exposed; there is no workaround in the document format.
3. Most PDF RCE chains in the wild chain an n-day in the viewer with a lure document; reduce exposure by patching rather than by parsing rules.
4. Never execute a suspected exploit on a host with a production account. Reproduce only in an isolated, snapshot-able sandbox with no shared credentials and no network egress.

## Recovering Redacted or Pixelated Text

**When to use:** A PDF appears to hide a credential or key by pixelating or covering an image, and the task explicitly requires extraction of the underlying content.

Preconditions: the original image object, and a suitable reference for comparison. Recovery is not guaranteed.

1. Extract the embedded raster images instead of screenshotting the page.
   ```bash
   pdfimages -all suspicious.pdf extracted-
   ```
2. Note that pixelation destroys pixels in the rendered view only; the underlying image object often still contains the original data — the extracted file above is the artifact to inspect.
3. Inspect the extracted image directly, offline, in an isolated environment.
   ```bash
   file extracted-000.png
   identify extracted-000.png
   ```
4. Attempt recovery using a reference image of the same subject for correlation; success depends on the image and reference quality, and visual recovery is not guaranteed.
5. Verify any recovered value against the account whose privileges matter, in a separate, authorized step.

Do not add a PDF extraction or image-recovery pass to a routine host-enumeration scan.

## Writing a Detection Rule

**When to use:** You need a repeatable alert for auto-executing PDFs across mail and web gateway logs.

Preconditions: `yara` installed for local validation; the rule must be tested against both malicious samples and benign corpora before deployment.

1. Start from a generic auto-exec template and validate it locally.
   ```bash
   yara -w suspicious.pdf susp_pdf.yar
   ```
2. Rule:
   ```yara
   rule Suspicious_PDF_AutoExec {
   meta:
   description = "Generic detection of PDFs with auto-exec actions and JS"
   author = "HackTricks"
   last_update = "2025-07-20"
   strings:
   $pdf_magic = { 25 50 44 46 } // %PDF
   $aa = "/AA" ascii nocase
   $openact = "/OpenAction" ascii nocase
   $js = "/JS" ascii nocase
   condition:
   $pdf_magic at 0 and ( all of ($aa, $openact) or ($openact and $js) )
   }
   ```
3. Test against benign PDFs from the business corpus to measure the false-positive rate; a rule that fires on every invoice is not deployable.
4. Broaden coverage with the polyglot indicator by adding an MHT/Word marker and requiring it with PDF magic.

## Building a Custom Parser

**When to use:** Standard tools cannot answer a structural question (object graph, per-stream filter behaviour, custom encoding).

Preconditions: an isolated analysis host. PDF parsers and renderers are attack surface when fed hostile files — CVE-2024-30284 in Acrobat/Reader is a reminder that this code path is reachable by attackers.

1. Use PeepDF (or pypdf) for bespoke parsing scripts.
   ```bash
   python3 -c "import peepdf; print(peepdf.__version__)"
   ```
2. Use PyMuPDF when page rendering to raster images is required.
   ```bash
   python3 -c "import fitz; print(fitz.__doc__)"
   ```
3. Contain the run: dedicated VM or container, no host mounts, no credentials, restricted egress, snapshot before each run.
4. Sanitize by normalising first with qpdf before feeding the file to any third-party parser.
   ```bash
   qpdf --qdf --decrypt suspicious.pdf sanitized.pdf
   ```
5. Record the exact tool versions used; parser behaviour differs between releases.

## Hardening and Containment

**When to use:** Building gateway controls for PDF ingress, or reducing the blast radius of untrusted attachments on user endpoints.

1. Sanitize at the gateway with a policy-controlled CDR product that explicitly removes JavaScript, embedded files, launch actions, forms, and multimedia. `qpdf --qdf` makes objects easier to inspect and `pdfcpu` validates and manipulates; neither command alone is proof that active content was removed — verify the output, do not assume.
2. Convert PDFs to images or PDF/A on a sandbox host to preserve visual fidelity while discarding active objects.
3. Enforce Reader "Enhanced Security" policy to disable JavaScript, multimedia, and 3D rendering on managed endpoints.
4. Keep Acrobat/Reader on the latest Continuous track; most observed RCE chains exploit n-day viewer flaws fixed months earlier.
5. Direct users to forward suspicious attachments (invoice and resume lures remain the dominant initial vector) to IR rather than opening them locally.
6. For reverse-proxy or mail-flow rules, block or alert on the object keys from the hunting section:
   ```bash
   grep -a -E '/OpenAction|/AA|/JS\b|/Launch|/EmbeddedFile' incoming.pdf
   ```

## Tool Reference

| Tool | Purpose | Key invocation |
|---|---|---|
| qpdf | structure, decrypt, QDF expansion, JSON view | `qpdf --qdf`, `qpdf --decrypt`, `qpdf --json` |
| pdfcpu | validate, extract, manipulate (Go) | `pdfcpu validate -mode strict`, `pdfcpu attachments extract` |
| pdfid.py | fast keyword statistics | `pdfid.py file.pdf` |
| pdf-parser.py | object/stream deep dive, search | `pdf-parser.py -a file.pdf` |
| PeepPDF | scriptable extraction, custom parsing | `peepdf "open file.pdf" ...` |
| pdfimages | raster extraction | `pdfimages -all file.pdf prefix-` |
| olevba | OLE/VBA macro extraction | `olevba file.doc` |
| binwalk | polyglot/carve detection | `binwalk -e file.pdf` |
| PyMuPDF | render pages, scriptable inspection | `import fitz` |
| pdf-inspector | browser object-graph visualizer | browser-based |
| YARA | detection rules | `yara -w file.pdf rule.yar` |
