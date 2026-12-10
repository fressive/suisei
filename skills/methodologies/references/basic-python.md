# Python Field Playbook

## Isolated environment bootstrap (venv)

**When to use:** Before installing any offensive tooling or vendored dependency; prevents host contamination and gives a clean, disposable interpreter for payload work.

**Preconditions:** Python 3 interpreter present. On Debian/Ubuntu, the `venv` module ships in the `python3-venv` package and is absent from the base `python3` install.

1. Install the module if `python3 -m venv` fails with `ensurepip is not available`:

```bash
sudo apt-get install python3-venv
```

2. Create and enter the environment. The directory name is the argument you pass to `venv`:

```bash
python3 -m venv pvenv
source pvenv/bin/activate
```

3. Install tooling into the active environment; leave it when finished:

```bash
pip install requests pytest
deactivate
```

Notes: `deactivate` only exits the current shell's environment; the folder persists. Activation script path is `<venv>/bin/activate`.

## Building wheels for vendored dependencies

**When to use:** When you need a dependency as a self-contained artifact (offline target, pinned toolchain) and the target project still ships a `setup.py`.

**Preconditions:** An active venv. Legacy path requires setuptools older than the versions that bundled `bdist_wheel`; current path requires `build`.

1. Detect the failing legacy path. The error text is the discriminator:

```
error: invalid command 'bdist_wheel'
```

2. Legacy fix (older setuptools-based projects only):

```bash
python3 -m pip install wheel
```

3. Current recommended workflow — do not invoke `setup.py` directly:

```bash
python3 -m pip install build
python3 -m build --wheel
```

## Payload data manipulation primitives

**When to use:** Core building blocks for every exploit script: encoding payloads to hex, decoding responses, parsing raw bytes.

**Preconditions:** Python 3.

1. Hex and byte conversion:

```python
b"ABC".hex() == "414243"
bytes.fromhex("414243") == b"ABC"
int.from_bytes(b"\x41\x42\x43", "big") == 0x414243
(0x414243).to_bytes(3, "big") == b"ABC"
"admin".encode() == b"admin"
b"admin".decode() == "admin"
```

2. Numeric and type conversions: `float(a)`, `int(a)`, `str(d)`, `ord("A") == 65`, `chr(65) == 'A'`, `hex(100) == '0x64'`, `hex(100)[2:] == '64'`, `isinstance(1, int)`.

3. Arithmetic traps: `3**2` is 9 (`3^2` is XOR); `2/3` is float 0.666…, `2//3` is integer 0.

## String and list slicing for parsing

**When to use:** Extracting tokens, headers, or fixed-offset fields out of raw responses.

**Preconditions:** Python 3. Tuples are immutable; lists are mutable ordered sequences.

```python
'abc'[0] == 'a'
'abc'[-1] == 'c'
'abc'[1:3] == 'bc'
"qwertyuiop"[:-1] == 'qwertyuio'
"a b".split(" ") == ['a', 'b']
" ".join(['a', 'b']) == "a b"
"abcdef".startswith("ab")
"abc" in "abcdef"
"abc\n".strip() == "abc"
"apbc".replace("p", "") == "abc"
3 * 'a' == 'aaa'
'a' + str(3) == 'a3'
```

Introspection of an object at runtime: `dir(str)` lists methods; `help(str)` prints the class definition.

## Container types for credential and config data

**When to use:** Storing host/credential/port tuples and mapping labels to values.

**Preconditions:** Python 3.

| Type | Operations |
|---|---|
| Tuple | immutable; `t1 = (1, '2')`; `t3 = t1 + t2`; singleton `(4,)`; empty `()`; `t1 += (4,)`; `list(t2)` to convert |
| List | `a = [1,2,3]`; `a + b`; `b.append(6)`; `tuple(a)` to convert |
| Dict | `d[1] == 'Jan'`; `list(d)` keys; `list(d.values())`; `d.update(other)`; `d.copy()` independent copy; `d.get('key', 0)` default |
| Set | `set(['a','b'])`; `.add()` (no dup), `.update([...])`, `.discard(x)` no error if absent, `.remove(x)` raises if absent, `.union/.intersection/.difference/.symmetric_difference`, `.pop()` arbitrary removal, in-place `*_update` variants |

## Ordering hooks for sorted output

**When to use:** Ordering custom records (e.g. scan results) by an implicit key.

**Preconditions:** Python 3. `__lt__` is the method consulted by `sort()`/`sorted()`.

```python
class Person:
    def __init__(self, name):
        self.name = name
        self.last_name = name.split(" ")[-1]
    def __lt__(self, other):
        if self.last_name == other.last_name:
            return self.name < other.name
        return self.last_name < other.last_name
```

Built-in sorts: `sorted([1, 43, 5, 3, 21, 4])`, `sum([1,2,3])`, `sorted(range(-5, 6), key=lambda x: x**2)`.

## Functional iteration and lazy evaluation

**When to use:** Mapping a transform over a response collection, filtering matches, aggregating.

**Preconditions:** Python 3 — `map()` and `filter()` return iterators; wrap in `list()` to print or index results. `reduce` moved to `functools`.

```python
from functools import reduce

list(map(tuple, [[1, 2, 3], [4, 5]]))
list(map(lambda x: x % 3 == 0, range(1, 10)))
list(filter(lambda x: x % 3 == 0, range(1, 10)))
reduce(lambda x, y: x * y, [1, 2, 3, 4]) == 24
(lambda x, y: x + y)(5, 3) == 8
```

`zip` truncates to the shorter iterable:

```python
for f, b in zip(foo, bar):
    print(f, b)
```

Closures and bound lambdas:

```python
def make_adder(n):
    return lambda x: x + n

plus3 = make_adder(3)
```

## Control flow and exception triage

**When to use:** Wrapping target calls so a single failure does not abort a multi-target run, and so the error text is captured for fingerprinting.

**Preconditions:** Python 3.

```python
def divide(x, y):
    try:
        result = x / y
    except ZeroDivisionError as e:
        print("division by zero! " + str(e))
    except TypeError:
        divide(int(x), int(y))
    else:
        print("result is", result)
    finally:
        print("executing finally clause in any case")
```

Loop forms: `if/elif/else`, `while`, `for i in range(0, 100)`, `for letter in "hola"`. Comments: `#` single line, `"""..."""` multi-line.

## Assert statements as a soft guard

**When to use:** Cheap sanity checks on internal invariants while scripting.

**Preconditions:** Python 3. **Caveat:** assertions are stripped under `python -O`; never rely on them for access control or input validation.

```python
def avg(grades, weights):
    assert len(grades) != 0, 'no grades data'
    assert len(grades) == len(weights), 'wrong number of weights'
```

## Generator-based streaming for large inputs

**When to use:** Processing huge wordlists, brute-force candidate sets, or large HTTP responses without loading them fully into memory.

**Preconditions:** Python 3.

```python
def my_gen(n):
    yield n
    yield n + 1

g = my_gen(6)
next(g)      # 6
next(g)      # 7
next(g)      # StopIteration
```

## Regex matching against responses

**When to use:** Extracting tokens, flags, error strings, and versions from HTTP bodies or command output.

**Preconditions:** `import re`.

```python
re.search(r"\w", "hola").group() == "h"
re.findall(r"\w", "hola") == ['h', 'o', 'l', 'a']
re.findall(r"\w+(la)", "hola caracola") == ['la', 'la']
```

| Token | Meaning |
|---|---|
| `.` | any char except newline |
| `\w` | `[a-zA-Z0-9_]` |
| `\d` | digit |
| `\s` | whitespace `[ \n\r\t\f]` |
| `\S` | non-whitespace |
| `^` | start of string/line |
| `$` | end of string/line |
| `+` `*` `?` | one-or-more, zero-or-more, optional |

Flags: `re.IGNORECASE`, `re.DOTALL` (dot matches newline), `re.MULTILINE` (`^`/`$` per line).

## itertools combinatorics for brute force

**When to use:** Enumerating candidate sets: parameter matrices, username/password permutations, header combinations.

**Preconditions:** Python 3. `itertools.batched` requires **Python 3.12+**; use a manual chunker below that.

```python
from itertools import product, permutations, combinations, combinations_with_replacement

list(product([1, 2, 3], [3, 4]))
list(product([1, 2, 3], repeat=2))
list(permutations('123', 2))
list(combinations('123', 2))
list(combinations_with_replacement('123', 2))
```

Chunking large candidate lists (3.12+):

```python
from itertools import batched
list(batched(range(10), 4))
# [(0, 1, 2, 3), (4, 5, 6, 7), (8, 9)]
```

## Timing decorator for slow-endpoint profiling

**When to use:** Measuring per-request latency to spot blind injection delays, rate limits, or slow authentication checks.

**Preconditions:** Python 3.

```python
from functools import wraps
import time

def timeme(func):
    @wraps(func)
    def wrapper(*args, **kwargs):
        start = time.time()
        result = func(*args, **kwargs)
        print(f"Execution time: {time.time() - start} seconds")
        return result
    return wrapper
```

## Filesystem traversal for loot and secrets

**When to use:** Sweeping a target directory for credentials, backup files, or source with hardcoded secrets.

**Preconditions:** Read access to the directory. `Path.walk()` requires **Python 3.12+**; use `os.walk()` on older interpreters.

```python
from pathlib import Path

for root, dirs, files in Path(".").walk():
    if ".git" in dirs:
        dirs.remove(".git")
    for name in files:
        if name.endswith((".py", ".env", ".bak")):
            print(root / name)
```

## Command execution without a shell

**When to use:** Running target-side commands from an agent. Prefer list-form invocation — `shell=False` is the default and avoids shell metacharacter injection.

**Preconditions:** Local execution rights on the agent host.

```python
import subprocess

cp = subprocess.run(
    ["id"],
    capture_output=True,
    text=True,
    check=True,
)
print(cp.stdout)
```

When a shell string is unavoidable, quote attacker-controlled tokens first:

```python
import shlex
cmd = f"grep -R {shlex.quote(user_controlled)} /var/www"
```

## Temporary storage for collected data

**When to use:** Staging downloads, exfiltrated data, or intermediate artifacts without predictable `/tmp/foo` paths that other local processes may predict.

**Preconditions:** Writable temp dir.

```python
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "loot.txt"
    out.write_text("secret\n")
    print(out.read_text())
```

## Safe archive extraction

**When to use:** Unpacking downloaded artifacts, source releases, or attacker-supplied archives during analysis.

**Preconditions:** For TAR: **Python 3.14+** enables the `data` filter by default. On older versions you must pass it explicitly. For ZIP: `zipfile` never sanitizes member names — you must validate.

1. TAR into a fresh temp directory, always with the filter set:

```python
import tarfile
import tempfile

with tempfile.TemporaryDirectory() as out:
    with tarfile.open("sample.tar.gz") as tf:
        tf.extractall(out, filter="data")
```

2. Even with `filter="data"`, extract into a fresh temp dir and validate written content before moving anything.

3. ZIP: reject member paths that escape the destination directory.

```python
import os
import zipfile

base = os.path.abspath("/tmp/unzip")
with zipfile.ZipFile("sample.zip") as zf:
    for info in zf.infolist():
        final_path = os.path.abspath(os.path.join(base, info.filename))
        if os.path.commonpath([base, final_path]) != base:
            raise ValueError(f"Path traversal inside ZIP: {info.filename}")
        zf.extract(info, base)
```

## Dangerous primitives to avoid

**When to use:** Reviewing your own tooling, or when a target offers a Python evaluation surface.

| Primitive | Risk | Action |
|---|---|---|
| `eval()` / `exec()` | Not sandboxes; full code execution | Never pass attacker-controlled strings |
| `ast.literal_eval()` | No code execution, but memory/CPU DoS on crafted input | Cap input size before calling |
| `pickle.loads()` | Arbitrary code execution on load | Never unpickle untrusted bytes |
| `assert` | Stripped under `python -O` | Not a control for auth/validation |
| `tarfile.extractall()` without filter | Path traversal / absolute paths | Use `filter="data"` |

## Operator quick reference: core syntax

| Operation | Expression |
|---|---|
| Exponent | `3**2` |
| True division / floor division | `2/3`, `2//3` |
| Comparisons | `i >= j`, `i <= j`, `i == j`, `i != j` |
| Boolean | `a and b`, `a or b`, `not a` |
| Comprehension | `mult1 = [x for x in range(1,10) if x % 3 == 0]` |
| Range in Python 3 | `range(0, 100)` returns an iterable (Python 2's `xrange`) |
