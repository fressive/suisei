## Office Document Triage

**When to use:** A downloaded or emailed attachment is a Word/Excel/PowerPoint file (`.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.rtf`, `.docm`, `.xlsm`) and you need to know what it actually contains before executing it.

**Preconditions:** Linux/macOS shell; `file`, `unzip`, `strings` present. `oletools` and `officedissector` required for the macro and OLE-parsing sections below.

1. Identify the true container type — do not trust the extension:

```bash
file /path/to/document
```

2. Classify the format family:
   - OLE/CFBF (legacy): `DOC`, `XLS`, `PPT`, `MSG`, `RFT`, `MHT` (magic `D0 CF 11 E0`).
   - OOXML (modern): `DOCX`, `XLSX`, `PPTX` — ZIP containers.
   - RTF/MHT: plain text with control words, not binary OLE.
   - Revit `RFA`: also OLE/CFBF but with a different internal layout — do not run generic Office OLE parsing assumptions on it.

3. Take a hash and keep the original untouched:

```bash
sha256sum /path/to/document
cp /path/to/document /tmp/work/document
```

4. Extract the OOXML ZIP container to inspect the hierarchy and XML parts:

```bash
mkdir -p /tmp/work/unzip && cd /tmp/work/unzip && unzip -o /tmp/work/document
find /tmp/work/unzip -type f | sort
```

5. Look for active content in the extracted tree:
   - `word/vbaProject.bin` — Word macros.
   - `xl/vbaProject.bin` — Excel macros.
   - `ppt/vbaProject.bin` — PowerPoint macros.
   - `word/embeddings/*.bin` — embedded OLE objects (another payload to triage recursively).
   - `customXml/` — data the application hides from the UI.

```bash
find /tmp/work/unzip -iname '*vbaProject*' -o -iname '*.bin' -o -iname '*.exe' -o -iname '*.js' -o -iname '*.hta'
```

6. Read the visible and hidden text of the document body without Office:

```bash
python3 -c "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);print('\n'.join(n for n in z.namelist() if n.endswith('.xml')))" /tmp/work/document
strings -a -el /tmp/work/document   # UTF-16LE strings (legacy OLE)
strings -a /tmp/work/document       # ASCII strings
```

## Macro Extraction with oletools

**When to use:** The document contains a `vbaProject.bin`, an OLE/CFBF stream, or you simply want a quick view of any embedded VBA without opening Office.

**Preconditions:** Python 3 with pip; administrative rights if installing system-wide.

1. Install:

```bash
sudo pip3 install -U oletools
```

2. Extract and print all macros (source, not decompiled):

```bash
olevba -c /path/to/document
```

3. Common triage variants:

```bash
olevba /path/to/document                 # default output
olevba -a /path/to/document              # analysis flags, flags suspicious behaviour
olevba --deobf /path/to/document          # deobfuscate if VBA stomping/obfuscation is suspected
```

4. Triage the OLE streams themselves (embedded objects, package streams, not only macros):

```bash
oleid /path/to/document
oleobj /path/to/document
```

5. Decision table for what the macro is doing:

| Macro artefact | Meaning | Next step |
|---|---|---|
| `AutoExec` | Runs when Word starts / on document open in some contexts | Treat as auto-trigger payload |
| `AutoOpen` | Runs when the document is opened in Word | Treat as auto-trigger payload |
| `Document_Open` | Word `Document.Open` event handler | Same auto-trigger path as `AutoOpen` |
| `Document_Close` | Runs on close | Same risk, lower priority |
| `Workbook_Open` / `Auto_Open` | Excel open-event handler | Auto-trigger payload |
| `Shell`, `CreateObject("WScript.Shell")`, `PowerShell`, `MSXML2.XMLHTTP`, `URLDownloadToFile` | Execution or download primitives | Extract the URL/command and reproduce in a sandbox |
| `Environ("...")`, `Environ` reads of user paths | Environment probing | Record values that steer behaviour |

## OfficeDissector and OLE Structure Inspection

**When to use:** You need a structural map of the OLE compound file — stream names, storages, and embedded payloads — rather than macro source only.

**Preconditions:** `officedissector` installed (`pip3 install officedissector`) or the standalone release available.

1. Dump the OLE structure:

```bash
python3 -m officedissector /path/to/document /tmp/work/od
find /tmp/work/od -type f | sort
```

2. Interpret the layout:

| OLE stream/storage | Contents | Notes |
|---|---|---|
| `WordDocument` | Legacy Word main stream | Word 6/95 vs Word 97+ differ; do not treat as text |
| `1Table` / `0Table` | Legacy Word table stream | Parsing requires FIB offsets, not raw strings |
| `Workbook` / `Book` | Legacy Excel | Password flag lives in the record stream |
| `PowerPoint Document` | Legacy PowerPoint | |
| `Macros` / `_VBA_PROJECT_CUR` | VBA project container | Compiled code; source is in the module streams |
| `VBA/dir` | VBA directory: module list, stream offsets | Maps compressed module names to source streams |
| `\x01Ole`, `\x01CompObj` | Embedded OLE object + class id | Recursively triage as a new document |
| `\x05SummaryInformation` | Metadata: author, timestamps, app version | Useful for timeline correlation |
| `ObjectPool/` | Embedded objects container | Often the real payload inside a decoy doc |

3. Extract the VBA compressed source yourself if `olevba` is unavailable:

```bash
python3 -c "from oletools.olevba import VBA_Parser; v=VBA_Parser('/path/to/document'); [print('==',f,'==\n',c) for f,_,c in v.extract_macros()]"
```

## VBA Macro Analysis: Junk Code

**When to use:** The macro source is long, hard to follow, and appears to branch into code paths that never execute — a deliberate reading sink to exhaust an analyst's time.

1. Locate constant-condition branches. Search the source for comparisons that cannot be true:

```bash
olevba -c /path/to/document | grep -nE 'If .*(=|<>|>)' 
olevba -c /path/to/document | grep -nE 'True|False|And |Or |Not '
```

2. Classify each branch before reversing it:

| Pattern | Reachability | Action |
|---|---|---|
| `If 1 = 2 Then` / `If False Then` | Unreachable | Skip body entirely |
| `If True Then` / `If 1 = 1 Then` | Always taken | Body is the real path |
| `If x = x Then` | Always true | Real path |
| `If 0 Then` | Unreachable | Skip |
| `Select Case` with no matching case | Fallthrough only | Trace the default branch |
| `GoTo` / `On Error Resume Next` chains | Error-swallowing | Follow the surviving path only |

3. Follow only the reachable path to the first I/O or execution primitive (`Shell`, `CreateObject`, `URLDownloadToFile`, `WinHttp`, `XMLHTTP`, file write, registry write).

4. Mark the payload boundary — everything after it in the source is often padding, and everything before it is often noise.

## VBA UserForms: Enumerating the Control Tree

**When to use:** A macro builds or reads a `UserForm`, and the data of interest is not visible when the document is opened — often because it is stored in overlapping, zero-size, or off-screen controls.

**Preconditions:** Macro source available (`olevba -c`); the target is a Word/Excel document containing `UserForm` modules.

1. Enumerate form modules in the extracted source:

```bash
olevba -c /path/to/document | grep -nE 'UserForm|\.Controls|TextBox|Label|Frame|Page|ComboBox'
```

2. Understand the hierarchy: forms, frames, and pages each expose their own `Controls` collection, and a control's container may itself be a container.

| Level | Container types | Access pattern |
|---|---|---|
| 1 | UserForm | `frm.Controls` |
| 2 | Frame, Page, MultiPage tab | `frm.Controls("Frame1").Controls` |
| 3 | Nested frames/pages | Recurse one level per container |

3. Enumerate recursively — do not stop at the top-level form:

```bash
olevba -c /path/to/document | grep -nE '\.Controls\(|Controls\.Count|For Each .* In .*\.Controls'
```

4. Read hidden properties of each control. Concretely:

| Property | Why it matters |
|---|---|
| `.Text` / `.Caption` | Payload string stored as visible text |
| `.Value` | Alternate payload location |
| `.Tag` | Arbitrary string, commonly used to stash data |
| `.Name` | May itself encode data (hex/base64) |
| `.Left` / `.Top` / `.Width` / `.Height` | Overlapping or zero-size controls hide data |
| `.Visible` | `False` controls are hidden from the user but readable |
| `.ControlSource` / `.RowSource` | Links to cell or data source |
| `.List` / `.ListBox` items | Payload in list entries |

5. Also enumerate controls that are never referenced in code — they exist only to carry data.

6. Extract the payload text programmatically after you know the names:

```bash
olevba -c /path/to/document > /tmp/work/macros.txt
grep -n 'TextBox' /tmp/work/macros.txt
```

## Dynamic Macro Analysis without Microsoft Office

**When to use:** Static reading is ambiguous (obfuscation, junk code, string building) and you need the macro's real behaviour, but you cannot or must not run Microsoft Office.

**Preconditions:** LibreOffice installed; the document is not password-protected, or the password is known.

1. Confirm LibreOffice availability:

```bash
soffice --version
```

2. Open the document with the LibreOffice Basic IDE to set breakpoints and watch variables, with macros enabled only in an isolated, disposable environment (never on a host with credentials or network trust).

3. Do not trust the desktop app for the *only* observation: LibreOffice's VBA compatibility layer is incomplete and may suppress or alter events.

4. Run the same file headless with macro logging to capture observed behaviour instead:

```bash
soffice --headless --norestore "macro:///Standard.Module1.Main" 
```

5. Complement with `olevba -a` behaviour flags and sandbox execution of any recovered URL or command; treat LibreOffice as a debugger for control flow, not as an authority on payload behaviour.

## GetObject and Automation Object Access

**When to use:** The macro calls `GetObject` — the data may live in an embedded or externally attached Automation object rather than in the visible document or a UserForm.

**Preconditions:** `GetObject` usage confirmed in macro source.

1. Locate every `GetObject` call and its argument:

```bash
olevba -c /path/to/document | grep -nE 'GetObject|CreateObject'
```

2. Classify the call by argument form:

| Call form | Resolution | Consequence |
|---|---|---|
| `GetObject("path")` | Reads a file and returns its Automation object | The payload is inside that file — triage it separately (it may be another OLE/OOXML document) |
| `GetObject(, "Class")` | Attaches to an already-running Automation server | Requires a running instance; behaviour depends on host state |
| `GetObject("path", "Class")` | File-backed Automation server | Same as file case, class determines the parser |

3. Enumerate the referenced file path and confirm it exists in the container:

```bash
find /tmp/work/unzip -type f | sort
olevba -c /path/to/document | grep -nE 'GetObject\("'
```

4. Recursively triage the referenced file with the same OLE/OOXML workflow — the retrieved object may carry its own macros, streams, or hidden controls.

5. Inspect both the returned object and the UserForm control tree; a macro commonly reads from one and writes to the other.

## Rapid Triage Summary

**When to use:** You need a decision on whether a document is hostile, quickly, before deeper work.

| Question | Check | Hostile signal |
|---|---|---|
| Real format? | `file` | OLE or ZIP masquerading as a legacy extension |
| Macro present? | `olevba -c`, `find -iname '*vbaProject*'` | Any `vbaProject.bin` |
| Auto-trigger? | grep `AutoExec\|AutoOpen\|Document_Open\|Workbook_Open` | Present |
| Network/exec? | grep `Shell\|XMLHTTP\|WinHttp\|URLDownloadToFile\|CreateObject` | Present |
| Embedded payload? | `oleobj`, `find -iname '*.bin'` | Embedded OLE package |
| Hidden data? | UserForm control tree, `oleid` | Non-visible/overlapping controls |
| Metadata anomaly | `oleid` | Author/timestamps inconsistent with claimed origin |
