# angr Field Playbook

Symbolic execution and binary analysis engine for Python. Use it to find inputs that reach a target address, to recover control-flow graphs, and to run a program's logic in a sandboxed simulator instead of on the live host.

## Installation

**When to use:** any time you need angr on a fresh box; the engine requires a C toolchain and headers for some dependencies.

Preconditions: Linux/macOS with Python 3.9+ (angr's supported interpreters), `pip` available, and network access to PyPI.

1. Install build prerequisites:

```
sudo apt-get install python3-dev libffi-dev build-essential
```

2. Create an isolated virtualenv and install angr:

```
python3 -m pip install --user virtualenv
python3 -m venv ang
source ang/bin/activate
pip install angr
```

3. Verify the import and confirm the binary format support modules are present:

```
python -c "import angr; print(angr.__version__)"
```

4. Optional: install `ipython` for interactive REPL use, and `monkeyhex` to render numeric results in hexadecimal automatically:

```
pip install ipython monkeyhex
```

## Project Loading

**When to use:** opening a target binary to inspect its architecture, entry point, or loader options.

1. Load a binary and query its metadata:

```python
import angr
import monkeyhex

proj = angr.Project('/bin/true')
proj.arch.name          # 'AMD64'
proj.arch.memory_endness  # 'Iend_LE'
proj.entry              # 0x4023c0
proj.filename           # '/bin/true'
```

2. Load non-standard or malformed binaries by forcing backend and architecture:

```python
angr.Project('examples/fauxware/fauxware',
             main_opts={'backend': 'blob', 'arch': 'i386'},
             lib_opts={'libc.so.6': {'backend': 'elf'}})
```

3. Instantiate the project with automatic load-time analysis disabled when you want fast repeated runs:

```python
proj = angr.Project('/bin/true', auto_load_libs=False)
```

4. Redirect the working directory and argv the simulated program sees:

```python
proj = angr.Project('/bin/true', main_opts={'base_addr': 0x400000})
```

## Loaded Object Inspection

**When to use:** you need to know which shared libraries, address ranges, or images the target pulls in before writing constraints.

| Property | Returns |
|---|---|
| `proj.loader.min_addr` | lowest mapped address |
| `proj.loader.max_addr` | highest mapped address |
| `proj.loader.all_objects` | every loaded object (main, libs, extern, TLS) |
| `proj.loader.shared_objects` | only shared libraries |
| `proj.loader.all_elf_objects` | ELF images only (Linux targets) |
| `proj.loader.all_pe_objects` | PE images only (Windows targets) |
| `proj.loader.find_object_containing(addr)` | object owning an address |

1. Enumerate loaded images and address coverage:

```python
proj.loader.min_addr
proj.loader.max_addr
proj.loader.all_objects
proj.loader.shared_objects
proj.loader.all_elf_objects
proj.loader.all_pe_objects
proj.loader.find_object_containing(0x400000)
```

2. Confirm whether a libc was resolved for the target's platform before relying on libc call behavior:

```python
any('libc' in o for o in proj.loader.all_objects)
```

## Main Object and Symbols

**When to use:** you need import/export tables, segment layout, executable-stack status, or the runtime address of a libc function.

1. Inspect the main binary object:

```python
obj = proj.loader.main_object
obj.execstack        # True if NX stack is not enforced
obj.pic              # True if position-independent
obj.imports
obj.segments
obj.sections
obj.find_segment_containing(obj.entry)
```

2. Resolve a symbol from the main object and check whether it is imported or exported:

```python
main_strcmp = proj.loader.main_object.get_symbol('strcmp')
main_strcmp.is_export   # False
main_strcmp.is_import   # True
main_strcmp.resolved_by # providing object for the import
```

3. Inspect a libc symbol's addressing (rebased vs linked vs relative):

```python
strcmp = proj.loader.find_symbol('strcmp').referenced
strcmp.name
strcmp.owner
strcmp.rebased_addr
strcmp.linked_addr
strcmp.relative_addr
strcmp.is_export
```

4. Look up the address of a PLT stub or any named function for later hooking:

```python
proj.loader.find_symbol('strcmp')
proj.loader.main_object.plt
```

## Basic Blocks

**When to use:** you need per-block disassembly or want to pin down the exact instruction addresses of a branch.

1. Materialize the block at an address and print its disassembly:

```python
block = proj.factory.block(proj.entry)
block.pp()
```

2. Extract instruction counts and addresses for scripting (e.g., to build `avoid` lists):

```python
block.instructions       # number of instructions
block.instruction_addrs  # [0x401670, 0x401672, ...]
```

3. Get the raw capstone instruction objects for opcode-level checks:

```python
for insn in block.capstone.insns:
    print(hex(insn.address), insn.mnemonic, insn.op_str)
```

## State Construction

**When to use:** you need a starting point for symbolic execution: at the entry point, at a specific function, or with uninitialized memory.

Preconditions: a loaded `Project`; `entry_state`/`full_init_state` run the binary's init path and can be slow on large targets.

| Constructor | Use |
|---|---|
| `proj.factory.entry_state()` | start at the program entry point |
| `proj.factory.blank_state()` | uninitialized memory/registers |
| `proj.factory.full_init_state()` | run initializers, then land at entry point |
| `proj.factory.call_state(addr, *args)` | invoke one function directly |
| `proj.factory.deadstate()` | terminal state |

1. Create an entry state and read/write registers and memory:

```python
state = proj.factory.entry_state()
state.regs.rip
state.mem[proj.entry].int.resolved   # as a claripy BV
state.mem[proj.entry].int.concrete    # as a python int
state.regs.rsi = state.solver.BVV(3, 64)
state.mem[0x1000].long = 4
```

2. Pass concrete or symbolic argv/env into the entry state (always supply `argv[0]` if the program reads it):

```python
state = proj.factory.entry_state(args=['/bin/true', 'AAAA'], env={'FOO': 'bar'})
```

3. Make `argc` symbolic and constrain it to the argument count:

```python
argc = state.solver.BVS('argc', 64)
state = proj.factory.entry_state(args=['/bin/true'], argc=argc)
state.solver.add(argc <= 1)
```

4. Build a `call_state` to invoke a single function, wrapping pointer arguments in `PointerWrapper`:

```python
state = proj.factory.call_state(proj.entry, angr.PointerWrapper(b'point to me!'))
```

## Simulation Manager

**When to use:** you need to drive execution step by step and partition states by outcome.

1. Create the manager from a state and step once:

```python
simgr = proj.factory.simulation_manager(state)
simgr.step()
simgr.active[0].regs.rip
```

2. Inspect the partitioned state buckets after each step:

```python
simgr.active       # still running
simgr.deadended    # reached a ret/terminal state
simgr.unconstrained
simgr.sim_deadended
```

3. Move states between buckets manually when you want to steer exploration:

```python
simgr.move('active', 'deadended')
simgr.stash.stash = simgr.deadended
simgr.drop(stash='find')
```

4. Run a bounded number of steps instead of exploring unbounded:

```python
simgr.run(n=100)
```

## Bitvectors and Symbolic Constraints

**When to use:** you need to express an input value, constrain the program's arithmetic, or solve for a concrete input satisfying it.

1. Create concrete and symbolic bitvectors:

```python
state = proj.factory.entry_state()
bv = state.solver.BVV(0x1234, 32)
state.solver.eval(bv)
bv.zero_extend(30)
bv.sign_extend(30)
x = state.solver.BVS('x', 64)
y = state.solver.BVS('y', 64)
```

2. Build and inspect an AST:

```python
tree = (x + 1) / (y + 2)
tree.op
tree.args
tree.args[0].op
tree.args[0].args
tree.args[0].args[1].op
tree.args[0].args[1].args
```

3. Constrain and solve:

```python
state = proj.factory.entry_state()
input_bv = state.solver.BVS('input', 64)
operation = (((input_bv + 4) * 3) >> 1) + input_bv
state.solver.add(operation == 200)
state.solver.eval(input_bv)
```

4. Inspect and adjust the constraint set on a live state:

```python
state.solver.constraints
state.solver.add(input_bv != 0)
state.solver.eval(input_bv)
```

## Finding Paths to a Target Address

**When to use:** you want the concrete input that drives the program to a chosen address (crash site, `win` function, hidden branch).

Preconditions: you know the target address, and the binary is not stripped of the relevant control flow (analyze to recover CFG first).

1. Recover the control-flow graph before exploring (also gives you every basic block address):

```python
cfg = proj.analyses.CFGFast(normalize=True)
proj.kb.functions
proj.kb.functions[func_addr].block_addrs_set
proj.kb.functions[func_addr].calling_convention
```

2. Explore toward the target, avoiding known-bad addresses:

```python
simgr = proj.factory.simulation_manager(state)
simgr.explore(find=0x401000, avoid=[0x402000, 0x403000])
```

3. Classify the results:

```python
simgr.found
simgr.active
simgr.avoid
```

4. Extract the concrete input from a found state:

```python
found = simgr.found[0]
found.posix.dumps(0)      # argv of the found state
found.solver.eval(found.posix.dumps(0), cast_to=bytes)
```

## Symbolic stdin and File Input

**When to use:** the target reads data from stdin or a file and you want the bytes that satisfy a condition.

1. Attach a symbolic stdin stream to the state:

```python
state = proj.factory.entry_state()
state.posix.stdin = angr.SimFileStream(name='stdin', content=angr.SimFileContent(name='stdin', content=(angr.BVV('A'*8), angr.SimFileContent(name='stdin', content=angr.BVV(0,1), has_end=True))))
```

2. Use the simpler helper form for a fixed-length symbolic buffer:

```python
state = proj.factory.entry_state(stdin=angr.SimFileStream(name='stdin', content=(angr.BVS('stdin', 8*8),)))
```

3. Read back the solved stdin content:

```python
found.solver.eval(found.posix.stdin.content, cast_to=bytes)
```

4. For length-prefixed or multi-packet input, use `SimPackets` and constrain the packet contents:

```python
data = angr.SimPackets(name='stdin', content=[angr.BVS('pkt0', 8*8)])
state = proj.factory.entry_state(stdin=data)
```

## Calling and Hooking Functions

**When to use:** you must neutralize a library call (crypto, network, anti-debug) or redirect execution to your own stub.

1. Hook an address with a custom function that receives the state:

```python
@proj.hook(0x20000, length=5)
def my_hook(state):
    state.regs.rax = 1
```

2. Hook with an angr `SimProcedure` (a class — instantiate it yourself):

```python
stub_func = angr.SIM_PROCEDURES['stubs']['ReturnUnconstrained']
proj.hook(0x10000, stub_func())
```

3. Hook by symbol name instead of address:

```python
proj.hook_symbol('strcmp', angr.SIM_PROCEDURES['stubs']['ReturnUnconstrained']())
```

4. Verify and remove hooks:

```python
proj.is_hooked(0x10000)
proj.hooked_by(0x10000)
proj.unhook(0x10000)
```

5. Choose the hook kind when the callee must be skipped or re-implemented:

```python
proj.hook(0x10000, stub_func(), length=5, hook_type=angr.SIM_PROCEDURES)
```

## Detecting Input-Controlled Execution

**When to use:** you suspect a stack overflow or format-string style write reaches the instruction pointer and you want proof.

1. Step the simulation and test whether RIP is symbolic:

```python
state = proj.factory.entry_state()
simgr = proj.factory.simulation_manager(state)
simgr.step()
simgr.active[0].regs.rip.symbolic
```

2. Search for a state where the return address is attacker-controlled:

```python
state = proj.factory.entry_state()
simgr = proj.factory.simulation_manager(state)
simgr.explore(find=lambda s: s.regs.rip.symbolic)
```

3. When a symbolic RIP is found, enumerate the reachable targets:

```python
found = simgr.found[0]
found.solver.eval(found.regs.rip, cast_to=int)
```

4. For heap-style overflows, constrain the symbolic buffer length to the allocation size before exploring:

```python
state.solver.add(buf_len <= 0x40)
```

## Concrete Execution and State Inspection

**When to use:** you want the real register/memory values, the process exit code, or a dumped argv of a state.

1. Read registers and memory of a state:

```python
state.regs.rax
state.regs.eax
state.memory.load(0x400000, 4)
state.memory.store(0x400000, state.solver.BVV(0x41, 8))
```

2. Concretize a symbolic value:

```python
state.solver.eval(state.regs.rax)
state.solver.eval(state.regs.rax, cast_to=int)
```

3. Dump the simulated program's argv and environment:

```python
state.posix.dumps(0)
state.posix.dumps(1)
state.posix.environ
```

4. Check whether a state reached the exit code you want:

```python
state.posix.exit_code
```

## Outputting and Verifying Results

**When to use:** you have a found state and need a reproducible, verifiable input.

1. Print the winning input bytes:

```python
print(simgr.found[0].posix.dumps(0))
```

2. Write the input to a file for offline replay:

```python
open('found_input.bin', 'wb').write(simgr.found[0].solver.eval(simgr.found[0].posix.stdin.content, cast_to=bytes))
```

3. Re-verify by replaying the concrete input against the live binary:

```
printf 'AAAA' | ./target
```

4. Record the target address, avoid list, and constraints so the run is reproducible.

## Working Examples

**When to use:** you need a starting template for path finding, input modeling, function hooks, or checking input-controlled instruction pointers.

Preconditions: angr installed and the example directory available.

1. Run the bundled examples (path finding, symbolic stdin, call_state, hooking):

```
python examples/fauxware/solve.py
python examples/symbolic_stdin.py
python examples/symbolic_exec.py
```

2. Adapt the pattern for your own target: load project → pick state factory → `explore(find=..., avoid=...)` → extract from `simgr.found`.
]<]minimax[>[</content>]<]minimax[>[<path>/tmp/angr-playbook.md]<]minimax[>[</path>]<]minimax[>[</invoke>
]<]minimax[>[</tool_call>
