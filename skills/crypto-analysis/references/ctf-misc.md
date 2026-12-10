# Crypto CTF Misc — Operational Field Playbook

## Scope

Techniques for crypto-style challenges whose solution hinges on an exotic interpreter, a custom VM, or a preloaded secret in interpreter state. Every step below is operator-executable.

---

## Esoteric Language Execution

### When to use

- The challenge supplies source that is not valid in any mainstream language (C, Python, JS, Ruby, shell).
- The source is short, dense, and dominated by punctuation.
- Running the source produces output that is not the flag and is not readable text.

### 1. Fingerprint the language

Identify by distinctive token before attempting to run anything.

| Distinctive tokens | Language family |
|---|---|
| `>< v^` , `,` `;` `:` `\` `!` `_` `\|` `g` `p` | Befunge / Funge-98 / Befunge-93 |
| `+ - < > [ ] . ,` | Brainfuck (+ variants: Braincrash, Ook!, Smallfuck) |
| 8-char alphabet `ji*p</vo` | Malbolge |
| Invisible: space, tab, newline only | Whitespace |
| `HAI 1.2` / `KTHXBYE` | LOLCODE |
| `IT'S SHOWTIME` / `GET IT UP` | ArnoldC |
| `DO ... PLEASE ... (INTERCAL)` | INTERCAL |
| `Ingredients.` / `Serves 4.` | Chef |
| `moo` | COW / Cow Language |
| `mov` / `dood` style single-letter ops | Piet (colors), GolfScript, ><>, Malthkat |
| `(+`, `)`, `:`, `*`, `rot` | SKI combinators |
| `0x` / `x` cells, `in` / `out` | Piet variants, Cow-like stacks |

Corroborating search (offline against any local corpus, or via a web search engine):

```bash
grep -rIl --exclude-dir=.git 'mov\|dood\|IT.S SHOWTIME' . | head
```

Esolang wiki (esolangs.org) is the canonical index of language names, specs, and interpreters — use it to match the fingerprint to a spec and to a reference implementation.

### 2. Get an interpreter

Check locally first, then container, then hosted judge.

```bash
command -v befunge-98 funge befunge malbolge brainfuck bf 2>/dev/null
```

Container route (Esolang publishes `esolang/*` images for several languages):

```bash
docker run --rm -it -v "$PWD":/work -w /work esolang/befunge program.bf
docker run --rm -it -v "$PWD":/work -w /work esolang/brainfuck program.bf
docker run --rm -it -v "$PWD":/work -w /work esolang/malbolge program.m
```

If no image exists for the language, use the reference C/C++ source from the Esolang wiki and build it locally:

```bash
git clone <esolang-language-repo> && cd <esolang-language-repo>
make
./interpreter < ../program.src
```

Only fall back to a hosted online interpreter when the language has no local build; treat hosted execution as untrusted (the program may read/write files on that host).

### 3. Treat execution output as possibly layered

If the program runs cleanly but prints nothing useful, assume a post-processing layer (encoding, compression, cipher) rather than a broken program.

```bash
file out.bin
xxd out.bin | head -20
base64 -d out.bin > step1.bin
gzip -dc out.bin > step1.bin
python3 - <<'PY'
import zlib,sys
d=open('out.bin','rb').read()
for w in (zlib.MAX_WBITS,-zlib.MAX_WBITS,31):
    try:
        sys.stdout.buffer.write(zlib.decompress(d,w)); break
    except Exception: pass
else:
    sys.stdout.buffer.write(d)
PY
openssl enc -d -aes-256-cbc -in out.bin -K 00..  -iv 00..   # only if a key is given elsewhere
```

### 4. Recover the flag pattern

```bash
strings -n 8 out.bin
grep -aoE '[A-Za-z0-9_]{3,}\{[^}]{3,}\}' out.bin
```

---

## Exfiltrating Preloaded Interpreter State (Befunge-class custom VM)

### When to use

- The service accepts esoteric-language source and executes it with a **custom interpreter** supplied by the challenge.
- The challenge description hints that something is "already there" (a flag, key, hash) rather than something to compute.
- You control the executed source, and the interpreter exposes at least one output opcode.

### Preconditions (all must hold)

| Requirement | Detail |
|---|---|
| Source control | The service executes the source you submit, not a fixed program. |
| Output opcode | `,` (pop-and-print) present in the dialect. |
| Secret location | Known to be preloaded on the Befunge stack (common) — or in grid memory/registers if not. |
| Underflow semantics | Known. Example implementation prints a zero/NUL or stops when the stack empties. |
| Instruction limit | Known. Example implementation halts after 1,024 instructions. |
| Stack order | Secret preloaded in reverse order → stack top holds the **last** character first. |

If the interpreter stops on stack exhaustion, an unconditional print loop is sufficient — it terminates by itself.

### 1. Confirm the dialect before emitting code

Read the interpreter source the challenge provides. Determine:

- Underflow behavior of `,` (NUL / 0 / error / halt).
- Instruction or step cap.
- Whether `g`/`p` (Funge-98 grid get/put) exist.
- Whether registers `:`/`;` exist.
- Whether the preloaded bytes are on the stack, in a register, or in grid cells.

### 2. Emit the minimal print loop

Program (`program.bf`):

```text
,>
```

Semantics: `,` pops the top of the stack and prints it; `>` advances the instruction pointer right. Blank cells are no-ops, so the pointer runs to the grid edge, wraps, and re-executes `,` — printing successive stack bytes until the stack is exhausted (or the instruction limit trips).

```bash
printf ',>' > program.bf
docker run --rm -it -v "$PWD":/work -w /work esolang/befunge program.bf | tee out.txt
```

### 3. Correct for a reversed preloaded secret

If the printed bytes come out reversed relative to the expected flag:

```bash
python3 - <<'PY'
data=open('out.txt','rb').read().rstrip(b'\x00\n')
print(data[::-1].decode('latin-1'))
PY
```

Use `\` (swap top two) or emit one extra `,` to shift the print order if the dialect allows it.

### 4. Reach a secret that is not on the stack

| Where it lives | Probe | Note |
|---|---|---|
| Grid cell (Funge-98) | `,` replaced by `p`/`g` on a guessed coordinate | Try `0g` … `N g` for small grids; inspect interpreter init code for the write location. |
| Register | `:` / `;` | Print register values instead of stack bytes. |
| Tape (Brainfuck-like dialect) | `,` (read) / `.` (write) | Switch to the tape output opcode if `,` is input in this dialect. |
| Environment/file | interpreter's `load`/`read` primitives | Only if the dialect exposes them. |

### 5. Useful opcode reference for Befunge-class dialects

| Opcode | Effect |
|---|---|
| `,` | pop and output |
| `.` | pop and output as integer |
| `:` `;` | copy top / duplicate top |
| `\` | swap top two |
| `!` | logical not |
| `_` `\|` | horizontal / vertical conditional branch |
| `>` `<` `^` `v` | move instruction pointer |
| `#` | trampoline (skip next cell) |
| `g` `p` | grid get / put |
| `&` `~` | read integer / read character |
| `'` | fetch next cell's value (Funge-98) |
| `(` `)` | pop stack, jump |

### 6. Verify

```bash
grep -aoE '[A-Za-z0-9_]+\{[^}]+\}' out.txt
```

### Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| No output at all | Secret not on stack; interpreter never had a print opcode hit | Inspect interpreter init; probe grid/registers/tape (§4). |
| Output is NULs/zeros | Underflow yields 0, secret already consumed, or byte order wrong | Emit fewer/extra `,`; swap bytes; dump raw hex. |
| Output truncated mid-flag | Instruction/step cap too low | Print more per cycle (duplicate with `;`), or split across a loop that outputs per instruction; check cap in source. |
| Program hangs | Loop has no exit | Rely on the interpreter's stack-underflow stop, or bound the loop with `_`/`\|` and a counter. |
| Garbage, not text | Wrong opcode (`,` vs `.`), or numeric output | Switch to `.`; or write ASCII via arithmetic. |
