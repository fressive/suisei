# Z3 Field Playbook: Symbolic Constraint Solving for Reverse Engineering

## Environment and Preconditions

| Item | Requirement | Verify |
|---|---|---|
| Python | 3.8+ | `python3 --version` |
| Solver | `z3-solver` (bundles `z3` CLI + libz3) | `python3 -m pip install z3-solver` |
| Solver version | Any current stable; `Optimize`, `String`, `Array` APIs stable since 4.8.x | `z3 --version` |
| Input | Disassembly/decompiler output (Ghidra, IDA, Binary Ninja) of the predicate under test | — |
| Access | Local copy of the binary or its disassembly; no network required | — |

```bash
python3 -m pip install --upgrade z3-solver
z3 --version
python3 -c "import z3; print(z3.get_version_string())"
```

All snippets below are standalone scripts. Run as `python3 solve.py`.

## Declare Symbols and Assert Constraints (Boolean Core)

**When to use:** The check you're reversing is a boolean combination of independent flags, e.g. `(x || y || !z) && y`, or you need a fast satisfiability verdict before extracting a model.

1. Install the solver binding.
2. Create the solver instance; it accumulates constraints.
3. Declare each unknown as a `Bool`.
4. Push the boolean structure with `And` / `Or` / `Not`.
5. Call `check()` — `sat` means a model exists, `unsat` means your transcription of the logic is wrong.
6. Print `s.model()` to read the assignment.

```python
from z3 import *

s = Solver()          # accumulator for constraints

x = Bool("x")         # declare unknowns
y = Bool("y")
z = Bool("z")

# (x or y or !z) and y
s.add(And(Or(x, y, Not(z)), y))

print(s.check())      # sat / unsat
print(s.model())      # assignment that satisfies everything
```

## Integer and Real Arithmetic

**When to use:** The predicate is pure arithmetic over unbounded values (offset math, size computations, algebraic roots) with no wrap-around semantics.

1. Declare `Int` for integral values, `Real` for continuous ones.
2. Use `simplify()` to normalize a composite expression into independent conjuncts — this often reveals the actual comparisons the compiler emitted.
3. Use `solve()` for one-shot equation solving outside a solver context.
4. Increase precision with `set_option(precision=30)` before `solve()` when you need more decimal digits.
5. Remember `Real` supports irrational algebraic numbers exactly; `Int` does not.

```python
from z3 import *

x = Int('x')
y = Int('y')

# Normalize a compound condition into separate facts
print(simplify(And(x + 1 >= 3, x**2 + x**2 + y**2 + 2 >= 5)))
# And(x >= 2, 2*x**2 + y**2 >= 3)

r1 = Real('r1')
r2 = Real('r2')
print(solve(r1**2 + r2**2 == 3, r1**3 == 2))

set_option(precision=30)
print(solve(r1**2 + r2**2 == 3, r1**3 == 2))
```

## Read Back a Model

**When to use:** You need concrete values for the unknowns to craft a payload, and the solver returned `sat`.

1. Keep the solver handle; call `check()` first.
2. Take `s.model()`.
3. Evaluate each variable with `m.eval(var)` — `m.eval(var, model_completion=True)` substitutes free symbols.
4. For bit-vectors use `.as_long()`; for strings use `.as_string()`.

```python
from z3 import *

x, y, z = Reals('x y z')
s = Solver()
s.add(x > 1, y > 1, x + y > 3, z - x < 10)

print(s.check())
m = s.model()
for v in (x, y, z):
    print(v, "=", m.eval(v))
```

## Bit-Vector Arithmetic (Machine Semantics)

**When to use:** The binary performs fixed-width arithmetic — the default for compiled code. Use this instead of `Int` whenever truncation, wrap-around, or shifts appear.

1. Declare width explicitly: `BitVec('x', 16)` / `BitVecs('x y', 32)`.
2. Create constants at the same width: `BitVecVal(10, 16)`.
3. Arithmetic is modular at the declared width; equality of two's-complement and unsigned forms is width-sensitive.

```python
from z3 import *

x = BitVec('x', 16)
y = BitVec('y', 16)
e = BitVecVal(10, 16)

a = BitVecVal(-1, 16)
b = BitVecVal(65535, 16)
print(simplify(a == b))     # True  (same 16-bit pattern)

a = BitVecVal(-1, 32)
b = BitVecVal(65535, 32)
print(simplify(a == b))     # False (different widths)
```

## Signed vs Unsigned Comparison

**When to use:** The disassembly contains a conditional jump whose flags depend on the signedness of the comparison — a frequent source of "impossible" constraints.

1. Create operands at the target width.
2. Use `< <= > >= / % >>` for **signed** semantics.
3. Use `ULT ULE UGT UGE UDiv URem LShR` for **unsigned** semantics.
4. Test both variants when unsure; a jump that is unsigned rarely matches the signed transcription.

```python
from z3 import *

x, y = BitVecs('x y', 32)

# signed '>' forces x,y >= 1
print(solve(x + y == 2, x > 0, y > 0))

# same constraint written unsigned
print(solve(x + y == 2, UGE(x, 1), UGE(y, 1)))
```

| Operator class | Signed | Unsigned |
|---|---|---|
| Comparison | `< <= > >=` | `ULT ULE UGT UGE` |
| Division / remainder | `/ %` | `UDiv URem` |
| Shift right | `>>` (arith) | `LShR` (logical) |
| Bitwise | `& \| ~ ^` | same, width-limited |

## Bitwise and Shift Operators

**When to use:** The predicate masks, ANDs, rotates, or shifts bytes/words — typical of checksum loops, obfuscators, and hash comparisons.

1. Model operands as bit-vectors of the register width.
2. Use `&` (and), `|` (or), `~` (not), `^` (xor), `<<`, `LShR`, `>>`.
3. Combine with `Extract` to compare single bytes or half-words.
4. Verify width: shifting by ≥ bit-width yields zero, not a wrap.

```python
from z3 import *

x, y = BitVecs('x y', 32)

print(solve(x & y == ~y))
print(solve(x ^ y == 0x41424344))
print(solve(LShR(x, 4) == 0x0f0f0f0f))
```

## Uninterpreted Functions

**When to use:** The binary calls an opaque routine (custom hash, cipher, VM handler) whose implementation you don't have. `Function` gives it maximally flexible semantics so you can still constrain its input/output relationships.

1. Declare the function with sorts: `Function('f', IntSort(), IntSort())`.
2. Add constraints on applications (`f(f(x))`, `f(2)`).
3. `check()`; evaluate applications through the model to read intermediate values.

```python
from z3 import *

x = Int('x')
y = Int('y')
f = Function('f', IntSort(), IntSort())

s = Solver()
s.add(f(f(x)) == x, f(x) == y, x != y)

print(s.check())
m = s.model()
print("f(f(x)) =", m.evaluate(f(f(x))))
print("f(x)    =", m.evaluate(f(x)))
print("f(2)    =", m.evaluate(f(2)))

# Pin f(x) to a specific output and re-solve
s.add(f(x) == 4)
print(s.check())
print(s.model())
```

## Byte-Accurate Input Modeling

**When to use:** User input is compared byte-by-byte or reassembled into words. Modeling each byte as an 8-bit vector reproduces endianness, signedness, truncation, and rotation bugs exactly.

1. Declare one `BitVec(..., 8)` per input byte.
2. Rebuild words with `Concat` in the target's byte order (little-endian: highest byte first).
3. Constrain known bytes with `== ord(...)`.
4. Compare full words or halves with `Extract`.
5. Model rotates with `RotateLeft` / `RotateRight`; model extension with `ZeroExt` / `SignExt`.

```python
from z3 import *

b0, b1, b2, b3 = BitVecs('b0 b1 b2 b3', 8)
dword = Concat(b3, b2, b1, b0)          # little-endian uint32

s = Solver()
s.add(b0 == ord('A'), b1 == ord('B'), b2 == ord('C'), b3 == ord('D'))
s.add(Extract(15, 0, dword) == 0x4241)
s.add(RotateRight(dword, 8) == 0x41444342)

print(s.check())
print(hex(s.model().eval(dword).as_long()))
```

| Helper | Use |
|---|---|
| `Concat` | rebuild 16/32/64-bit values from bytes |
| `Extract` | compare high/low words, emulate masks |
| `ZeroExt` / `SignExt` | model extension bugs (zero vs sign) |
| `LShR` / `RotateLeft` / `RotateRight` | shifts and rotations in crackmes/hashes |

## Model Memory and Lookup Tables as Arrays

**When to use:** The check indexes into `buf[i]`, a lookup table, or emulated memory — or the binary shuffles values through memory before validating.

1. Declare an `Array` of index sort → value sort (`BitVecSort(32)` → `BitVecSort(8)` for byte memory).
2. Seed known cells with `Store`.
3. Read cells with `Select`, then `Concat` reads into words.
4. Add the target equality; `check()`.

```python
from z3 import *

mem = Array('mem', BitVecSort(32), BitVecSort(8))
mem = Store(mem, BitVecVal(0x1000, 32), BitVecVal(0x41, 8))
mem = Store(mem, BitVecVal(0x1001, 32), BitVecVal(0x42, 8))

word = Concat(
    Select(mem, BitVecVal(0x1001, 32)),
    Select(mem, BitVecVal(0x1000, 32))
)

s = Solver()
s.add(word == 0x4241)
print(s.check())
print(s.model())
```

## Incremental Solving for Branch Triage

**When to use:** You have the base constraints and need to know which comparison is responsible for an `unsat` result, or you want to replay recovered path conditions one branch at a time.

1. Add the shared/base constraints once.
2. Wrap each candidate branch constraint in `push()` / `pop()`.
3. `check()` inside the scope; pop discards it.
4. Alternative: pass `assumptions=[...]` to `check()` to test branches without mutating state.

```python
from z3 import *

x = BitVec('x', 32)
s = Solver()
s.add(x & 0xff == 0x41)

s.push()
s.add(x > 0x1000)
print("branch 1:", s.check())
s.pop()

s.push()
s.add(x < 0x1000)
print("branch 2:", s.check())
s.pop()

# assumption form
print("assume:", s.check(assumptions=[x > 0x1000]))
```

## Optimize for Usable Payloads

**When to use:** The solver returns *a* solution but you need a *good* one — printable bytes, a minimal checksum, or a fixed-length key.

1. Swap `Solver()` for `Optimize()`.
2. Add hard constraints (length, prefix, non-zero).
3. Add soft constraints with `add_soft(..., weight=...)` for preferences like printability.
4. Add an explicit objective: `minimize()` / `maximize()`.
5. `check()` then read the model; `o.lower()`/`o.upper()` give the objective bounds.

```python
from z3 import *

key = [BitVec(f'k{i}', 8) for i in range(6)]

o = Optimize()
for c in key:
    o.add(c != 0)
    o.add_soft(And(c >= 0x20, c <= 0x7e), weight=5)

o.minimize(Sum([If(And(c >= 0x20, c <= 0x7e), 0, 1) for c in key]))

print(o.check())
m = o.model()
print(bytes([m.eval(c).as_long() for c in key]))
```

## String and Sequence Constraints

**When to use:** The target validates a prefix, suffix, substring, or regex-like structure rather than doing arithmetic.

1. Declare `String` / `StringVal`.
2. Constrain `Length`, `PrefixOf`, `SuffixOf`, `Contains`, `IndexOf`.
3. `check()` and read `.as_string()`.
4. Switch back to 8-bit bit-vectors as soon as any arithmetic/rotation/cast appears.

```python
from z3 import *

serial = String('serial')
s = Solver()
s.add(Length(serial) == 10)
s.add(PrefixOf(StringVal("HTB{"), serial))
s.add(SuffixOf(StringVal("}"), serial))
s.add(Contains(serial, StringVal("_")))

print(s.check())
print(s.model()[serial].as_string())
```

## Batch Solving from SMT-LIB Files

**When to use:** Constraints come from a fuzzer harness, a symbolic-execution tool (Angr, KLEE, Triton), or another producer — you want to re-solve or check a model outside Python.

1. Emit SMT-LIB2 text (either `solver.to_smt2()` from Python or a generated `.smt2` file).
2. Solve with the CLI: `z3 file.smt2`.
3. For model checking, pass `-model` / use `(check-sat)` and `(get-model)` in the file.

```bash
z3 model.smt2
z3 -smt2 model.smt2
```

```python
from z3 import *

s = Solver()
s.add(BitVec('x', 32) == 0x41424344)
print(s.to_smt2())
```

## Sudoku Solver (Complete Reference Model)

**When to use:** Need a working multi-constraint solver template (all-different per row/column/box) as a scaffold for larger combinatorial problems.

1. Build the 9×9 `Int` matrix.
2. Constrain every cell to 1..9.
3. Constrain each row, column, and box to `Distinct`.
4. `check()`; iterate over `m.eval` values.

```python
from z3 import *

X = [[Int("x_%s_%s" % (i+1, j+1)) for j in range(9)] for i in range(9)]

s = Solver()

for i in range(9):
    for j in range(9):
        s.add(And(X[i][j] >= 1, X[i][j] <= 9))

for i in range(9):
    s.add(Distinct([X[i][j] for j in range(9)]))
    s.add(Distinct([X[j][i] for j in range(9)]))

for i in range(3):
    for j in range(3):
        s.add(Distinct([X[3*i+k][3*j+l] for k in range(3) for l in range(3)]))

print(s.check())
m = s.model()
for i in range(9):
    print(" ".join(str(m.eval(X[i][j])) for j in range(9)))
```

## Constraint Extraction Workflow from a Binary

**When to use:** Starting from raw assembly/decompiler output and needing a reproducible path to a solved constraint set.

1. Locate the validation routine: the routine that returns success/failure and is dominated by the input buffer.
2. Isolate the comparison block; note each operand's width, source register, and whether the jump is signed or unsigned.
3. Transcribe one constraint per comparison: register value → symbolic variable.
4. Replace immediate constants with `BitVecVal` at the correct width; keep `Extract` for byte compares.
5. Model pointer/table reads with `Array` + `Store`/`Select` if the operand comes from memory.
6. Assert the success condition (usually equality with the target value) and `check()`.
7. If `unsat`, bisect with `push()`/`pop()` to find the wrong constraint.
8. Read the model, convert to bytes, and validate against the live binary.

## Triage Table: `unsat` Causes

| Symptom | Likely cause | Fix |
|---|---|---|
| `unsat` with plausible constraints | signed vs unsigned mismatch | swap `<`/`>` for `ULT`/`UGT` |
| `unsat` only for byte-level checks | wrong byte order | reverse `Concat` argument order |
| `unsat` on truncation-sensitive code | used `Int` instead of `BitVec` | redeclare at correct width |
| Model values wildly wrong | missing `ZeroExt`/`SignExt` | add extension ops on widening |
| `unsat` on extension checks | signed extension assumed, unsigned actual | try `SignExt` vs `ZeroExt` |
| `unsat` with table lookups | `Select` index width mismatch | use `BitVecSort(32)` indices consistently |
| Model valid but rejected by binary | wrong jump polarity / branch taken | invert the comparison, re-check |
| Solver hangs | unbounded nonlinear constraints | bound variables, set `timeout` |

## Solver Timeouts and Options

**When to use:** Constraint sets are large enough to stall, or you want reproducible bounded runs.

1. Set a per-solver timeout in milliseconds: `s.set(timeout=10000)`.
2. Set global precision for reals: `set_option(precision=30)`.
3. Enable model completion when evaluating unknown symbols.
4. Treat `unknown` (timeout) as "constraints too loose" — tighten or split the problem.

```python
from z3 import *

s = Solver()
s.set(timeout=10000)
x = BitVec('x', 32)
s.add(x * x == 123456789)
print(s.check())
```

## Useful API Reference

| Task | Call |
|---|---|
| Declare variable | `Int('x')`, `Real('x')`, `Bool('x')`, `BitVec('x',32)`, `BitVecs('x y',32)`, `String('s')` |
| Declare constant | `BitVecVal(10, 16)`, `IntVal(3)`, `StringVal("AB")` |
| Combine constraints | `And`, `Or`, `Not`, `Implies`, `Distinct` |
| Bit ops | `Concat`, `Extract`, `ZeroExt`, `SignExt`, `LShR`, `RotateLeft`, `RotateRight` |
| Memory | `Array`, `Store`, `Select` |
| Strings | `Length`, `PrefixOf`, `SuffixOf`, `Contains`, `IndexOf`, `SubString` |
| Model access | `s.model()`, `m.eval(v)`, `m[v]`, `.as_long()`, `.as_string()` |
| Triage | `s.push()`, `s.pop()`, `s.check(assumptions=[...])`, `s.assertions()` |
| Optimization | `Optimize()`, `add_soft(c, weight=n)`, `minimize()`, `maximize()`, `o.lower()` |
| Utilities | `simplify()`, `solve()`, `set_option(precision=n)`, `s.set(timeout=ms)` |
