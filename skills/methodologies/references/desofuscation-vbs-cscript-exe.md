## Debug Output via WScript.Echo

**When to use:** You need to see intermediate values (decoded payloads, loop counters, decoded characters) while stepping through a suspicious VBS/VBE file, and no debugger attachment is possible.

Numbered actions:

1. Insert `WScript.Echo` statements at the points where you need to observe state — inside decode loops, before/after string transformations, and at branch points.
2. Echo the variable, not the whole object graph, to keep output readable:
   ```vbs
   Wscript.Echo "Like this?"
   ```
3. Run the script under the console host (`cscript.exe`), not the GUI host (`wscript.exe`). Under `cscript.exe`, `WScript.Echo` writes to the console/stdout; under `wscript.exe` it displays a message box and is invisible in redirected output.
4. Redirect or capture stdout when running in a controlled lab so output interleaves predictably with any spawned processes:
   ```
   cscript.exe //NoLogo file.vbs > out.log 2>&1
   ```
5. To print a single character without a trailing newline (useful for dumping a decoded string byte by byte), combine `WScript.Echo` with `Chr(13)`:
   ```vbs
   WScript.Echo sChar & Chr(13)
   ```

Preconditions: `WScript` object available (VBScript/VBE host). The host must be `cscript.exe` for console output.

## Comment Syntax for Annotating and Stripping Code

**When to use:** You want to annotate your own notes inside a copied analysis copy of the malicious script, or you need to remove dead/duplicated blocks to shrink the file during deobfuscation.

Numbered actions:

1. A single apostrophe starts a comment that runs to end of line; it is the only comment marker in VBScript/VBE:
   ```vbs
   ' this is a comment
   ```
2. There is no block-comment form. To comment out a multi-line region, prefix every line with `'`.
3. `Rem` is also accepted as a comment keyword and behaves identically.
4. When deobfuscating, search for apostrophes at line starts to strip author notes, dead code, and disabled payloads:
   ```
   grep -n "^\s*'" file.vbs
   ```
5. Renaming the original to a `.vbs` copy before editing avoids mutating the original sample; keep the hash of the original for chain-of-custody.

Preconditions: none for syntax; an analysis copy is recommended for safety.

## Running the Script in the Console Host

**When to use:** You need to execute a VBS sample to observe its behavior, trigger its decode routine, or capture its dropped artifacts — typically inside an isolated sandbox.

Numbered actions:

1. Ensure the file has a `.vbs` extension (or pass an explicit path). `cscript.exe` requires the script path as its argument.
2. Run with the console host:
   ```
   cscript.exe file.vbs
   ```
3. Useful `cscript.exe` switches:
   - `//NoLogo` — suppress the version banner
   - `//B` — batch mode: suppress prompts and script error dialogs, returning error codes to the shell
   - `//E:<encoding>` — force the script encoding (e.g. `//E:65001` for UTF-8); use this when the script uses `ChrW`/`StrConv` and mojibake appears
   - `//U` — force Unicode (UTF-16LE) interpretation of the script
   - `//Job:<name>` — run as a background job that keeps running after cscript exits
   - `//T:<seconds>` — kill the script after a timeout
   - `//I` — run the script interactively (default)
   ```
   cscript.exe //NoLogo //B //T:30 file.vbs
   ```
4. Pass script arguments after the script name; read them with `WScript.Arguments`:
   ```
   cscript.exe //NoLogo file.vbs arg1 arg2
   ```
5. Confirm the host selection explicitly — `wscript.exe` produces GUI dialogs and hides stdout:
   ```
   where cscript.exe
   where wscript.exe
   ```
6. Execution preconditions and hardening:
   - Run inside a throwaway VM/sandbox with a snapshot before execution; VBS droppers commonly write payloads and set persistence.
   - Use `//B` to avoid hanging on a `MsgBox` or input prompt.
   - Prefer `//T:<seconds>` for samples containing loops or `Do ... Until` sleeps.
   - Network isolation unless you specifically need to observe C2 traffic.

Preconditions: `cscript.exe` is present by default with Windows Script Host (WSH); it is absent from some trimmed/Server Core images. Microsoft Defender may block `wscript.exe`/`cscript.exe` or the script itself — check `Event Viewer > Windows Logs > Security` for blocked items and consider an offline analysis snapshot for static-only review.

## Writing Decoded Data to Disk

**When to use:** You need to dump a decoded payload (e.g. base64-decoded shellcode, an embedded PE, a dropped config) from memory to a file for offline analysis.

Numbered actions:

1. Note the limitation: the `TextStream` object is text-oriented. `CreateTextFile` performs text conversion; it is not binary-safe for arbitrary bytes. Treat the helper below as a text-writing example — for genuine binary output use `ADODB.Stream` with `Type = 2` (binary) and `SaveToFile`, or `MSXML2.DOMDocument.6.0` `Save`/`SaveBinaryToFile`.
2. Use `CreateTextFile` with an optional `ascii`/`unicode` argument to control encoding:
   - `CreateTextFile(path)` → default (`ascii` on most systems)
   - `CreateTextFile(path, True)` → overwrite an existing file
   - `CreateTextFile(path, True, True)` → Unicode (UTF-16LE) output
   - `CreateTextFile(path, True, False, 2)` → `2` = `Truncate` existing content, `1` = `Append`
3. Use the check-write-then-write helper to confirm the drop path is writable before writing the real payload:
   ```vbs
   Function writeBinary(strBinary, strPath)

   Dim oFSO: Set oFSO = CreateObject("Scripting.FileSystemObject")

   ' below lines purpose: checks that write access is possible!
   Dim oTxtStream

   On Error Resume Next
   Set oTxtStream = oFSO.createTextFile(strPath)

   If Err.number <> 0 Then MsgBox(Err.message) : Exit Function
   On Error GoTo 0

   Set oTxtStream = Nothing
   ' end check of write access

   With oFSO.createTextFile(strPath)
   .Write(strBinary)
   .Close
   End With

   End Function
   ```
4. Under `cscript.exe` replace `MsgBox` with console output so a failure does not block automation:
   ```vbs
   If Err.number <> 0 Then WScript.Echo "ERR: " & Err.message : Exit Function
   ```
5. Call it with a decoded string and a target path, then verify the drop on disk:
   ```vbs
   writeBinary decodedPayload, "C:\Temp\stage1.bin"
   ```
6. Binary-safe alternative for raw bytes:
   ```vbs
   Set stm = CreateObject("ADODB.Stream")
   stm.Type = 2
   stm.Open
   stm.Write binaryByteArray
   stm.Position = 0
   stm.Type = 1
   stm.SaveToFile "C:\Temp\stage1.bin", 2
   stm.Close
   ```
7. Confirm the written artifact:
   ```
   dir C:\Temp\stage1.bin
   certutil -hashfile C:\Temp\stage1.bin SHA256
   ```

Preconditions: `Scripting.FileSystemObject` (Windows only, `scrrun.dll`), write permission on the target path, and `ADODB.Stream` requires MDAC/WSH on Windows. The write-check step requires `Err.Number` handling; with `On Error Resume Next` still active, `Err.Number` is non-zero on failure — keep `On Error GoTo 0` immediately after the probe, otherwise later errors are swallowed.

## Writing to a File with a Shell Redirect (No FSO)

**When to use:** You want a minimal, single-line drop primitive that avoids `Scripting.FileSystemObject` and is less likely to trip FSO-based detection.

Numbered actions:

1. Use the WSH `Exec` object to run `cmd.exe` and redirect output to a file:
   ```vbs
   Set sh = CreateObject("WScript.Shell")
   Set rc = sh.Exec("cmd /c echo payload > C:\Temp\drop.txt")
   ```
2. To write a multi-line string, loop over `Split(str, vbCrLf)` and append line by line:
   ```vbs
   Set fso = CreateObject("Scripting.FileSystemObject")
   Set f = fso.CreateTextFile("C:\Temp\drop.txt", True)
   f.Write strPayload
   f.Close
   ```
3. Read back for verification inside the script:
   ```vbs
   Set f = fso.OpenTextFile("C:\Temp\drop.txt")
   s = f.ReadAll
   f.Close
   WScript.Echo Len(s)
   ```
4. For a full binary read/compare cycle, use `MSXML2.DOMDocument.6.0`:
   ```vbs
   Set d = CreateObject("MSXML2.DOMDocument.6.0")
   d.Load "C:\Temp\drop.txt"
   ```

Preconditions: `WScript.Shell` and `WScript.Shell.Exec` are available in WSH; `Exec` returns a `WshExec` object whose `.ExitCode` must be polled to confirm completion.

## Common Obfuscation Patterns and Countermeasures

**When to use:** You are triaging a VBS sample whose source is unreadable and need to identify and neutralize the decoding layer quickly.

| Pattern | Indicator | Countermeasure |
|---|---|---|
| Chained `Chr()` concatenation | Long runs of `Chr( & ... )` or `Chr(&H..)` | Parse `Chr(` arguments, evaluate numerically, replace with literal string |
| `StrReverse` + indexed char read | `Mid(s, i, 1)` inside `For` loop | Reconstruct the string by executing the loop logic offline |
| `Replace()` / `Split()` / `Join()` chains | Nested calls, e.g. `Replace(Replace(x,..),..)` | Evaluate innermost-out; build a small decoder script |
| `Eval()` on decoded text | `Execute` / `Eval` / `ExecuteGlobal` | Dump the argument to a file *before* it is executed |
| `ChrW` with hex | `ChrW(&H4F)` | Decode codepoints to UTF-16 |
| Base64 via `MSXML2.DOMDocument` | `NodeTypedValue` / `Base64` property | Base64-decode the captured string with `certutil -decode` |
| Self-modifying `Execute` | Script re-runs itself | Capture at each `Execute` boundary with `WScript.Echo` |
| Environment/registry string assembly | `Environ()` / `CreateObject("WScript.Shell").RegRead` | Resolve values with `set`/`echo %VAR%` before decoding |

Numbered actions:

1. Extract every string literal and every `Chr`/`ChrW`/`Asc` expression into a table (literal, computed value, offset).
2. Build a standalone decoder script that reproduces only the decode layer and echoes the result — do not run the payload layer.
3. Prefer dumping to disk (see the file-writing sections) over dumping to console when the payload is long or binary.
4. Never call `Execute`/`Eval` on the decoded string in the same host as your analysis tooling; dump it first, then inspect in a separate sandbox.

Preconditions: a working copy of the sample; keep the decoder isolated from the network.

## Static Triage Without Execution

**When to use:** The sample is suspected of being malicious and you do not want to execute it at all (e.g. sandbox detection, or it targets a specific host).

Numbered actions:

1. Pull printable strings and identify the WSH API surface used:
   ```
   strings -n 6 file.vbs
   grep -aoE "(WScript\.[A-Za-z]+|CreateObject\([^)]*\)|ChrW?\([^)]*\)|ExecuteGlobal?|Eval\()" file.vbs
   ```
2. Identify referenced objects — these map directly to capabilities:
   | Object / method | Capability |
   |---|---|
   | `WScript.Shell` | process execution, registry read/write, env read |
   | `WScript.Shell.Exec` / `.Run` | hidden or visible process launch |
   | `WScript.Shell.RegRead/RegWrite/RegDelete` | persistence, config theft |
   | `Scripting.FileSystemObject` | file read/write/delete, folder enumeration |
   | `XMLHTTP` / `ServerXMLHTTP` / `WinHttp.WinHttpRequest.5.1` | HTTP C2, download |
   | `ADODB.Stream` | binary read/write, byte manipulation |
   | `MSXML2.DOMDocument.6.0` | base64, XML parsing, file save |
   | `Scripting.Dictionary` | decode tables / lookup maps |
   | `WScript.Network` | share enumeration and remote file access |
   | `Word.Application` / `Excel.Application` | COM-based lateral movement (fileless load) |
3. Check for known LOLBins and interpreters the script may invoke:
   ```
   grep -aoE "(mshta|cscript|wscript|powershell|rundll32|regsvr32|cmd\.exe|certutil|bitsadmin|msiexec|schtasks|net\.exe)" file.vbs
   ```
4. Look for WMI/COM invocation strings used for execution:
   ```
   grep -aoE "win32_[a-z_]+|WScript\.Shell\.Run[^)]*" file.vbs
   ```
5. Hash and record the sample before any modification:
   ```
   sha256sum file.vbs
   ```
6. Extract embedded payloads by scanning for long hex/base64 runs:
   ```
   grep -aoE "[A-Za-z0-9+/]{120,}={0,2}" file.vbs | base64 -d > embedded.bin
   grep -aoE "(\\\\x[0-9a-fA-F]{2}){8,}" file.vbs
   ```

Preconditions: `strings`, `base64`, `sha256sum` (or `certutil -hashfile` on Windows). Some samples are UTF-16LE encoded — convert before string extraction:
```
iconv -f UTF-16LE -t UTF-8 file.vbs > file.utf8.vbs
```

## Post-Decode Verification of Dropped Artifacts

**When to use:** A script wrote something to disk and you need to confirm what landed there before detonating further.

Numbered actions:

1. Snapshot the sandbox filesystem before and after execution, then diff:
   ```
   find /mnt/snapshot -type f -printf "%p %s\n" | sort > before.txt
   find /mnt/snapshot -type f -printf "%p %s\n" | sort > after.txt
   diff before.txt after.txt
   ```
2. Inspect each new file for type and entropy indicators:
   ```
   file newfile.bin
   xxd -l 64 newfile.bin
   ```
3. Hash the artifacts:
   ```
   sha256sum newfile.bin
   ```
4. Check for a PE header (`MZ`) and pull the compile timestamp and section names:
   ```
   xxd -l 2 newfile.bin
   strings -n 6 newfile.bin | head -50
   ```
5. If the sample is a downloader, capture the URL from the HTTP object usage and fetch the payload in isolation with a request logger rather than letting the sample fetch it.

Preconditions: filesystem snapshots or a sandbox with before/after capture; `file`, `xxd`, `strings`.
