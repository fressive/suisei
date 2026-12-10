## Preconditions and Setup

**When to use:** Before any technique below, confirm the target is a plain x86 ELF that angr can load, and that symbolic execution (not just disassembly) is the fastest route to the secret.

| Requirement | Detail |
|---|---|
| angr install | `pip install angr` (venv strongly recommended) |
| Target | ELF, non-PIE or with known slide; static preferred (dynamic loader paths confuse `entry_state`) |
| libc behavior | `scanf`/`printf` are hooked by angr only if the real symbols resolve; otherwise use `project.hook_symbol('__isoc99_scanf', ...)` |
| Tooling | `objdump -d`, `nm -C`, `readelf -h` to find addresses, symbols, and the PIE base |
| Time budget | Symbolically exploring a char-by-char compare explodes to 2^n branches; prefer the "manual constraint" and "hook" techniques |

Common address discovery commands:

```bash
nm -C ./binary | grep -i -E 'check|main|win|system'
objdump -d ./binary | grep -A5 '<check_equals'
readelf -h ./binary | grep Type
```

## Reach a Target Address

**When to use:** The binary contains a distinct success/failure branch and you know the address of the success block.

1. Load the project and start at the real entry point.
2. Set `good_address` to the first instruction of the success block, `avoid_address` to the failure block.
3. Explore and read the recovered stdin buffer.

```python
import angr
import sys

def main(argv):
    path_to_binary = argv[1]  # :string
    project = angr.Project(path_to_binary)

    # Start in main()
    initial_state = project.factory.entry_state()
    # Start simulation
    simulation = project.factory.simgr(initial_state)

    # Find the way yo reach the good address
    good_address = 0x804867d

    # Avoiding this address
    avoid_address = 0x080485A8
    simulation.explore(find=good_address, avoid=avoid_address)

    # If found a way to reach the address
    if simulation.found:
        solution_state = simulation.found[0]

    # Print the string that Angr wrote to stdin to follow solution_state
    print(solution_state.posix.dumps(sys.stdin.fileno()))
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Run it:

```bash
python3 solve.py ./binary
```

## Reach a Target Address by Output Predicate

**When to use:** You do not know the address of the success block, but the program prints a distinguishable string (e.g. `Good Job.` vs `Try again.`).

1. Start at the entry state.
2. Define `is_successful` / `should_abort` as byte-substring predicates over the simulated stdout fd.
3. Pass the callables to `explore(find=..., avoid=...)` instead of raw addresses.

```python
# If you don't know the address you want to recah, but you know it's printing something
# You can also indicate that info

import angr
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)
    initial_state = project.factory.entry_state()
    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        #Successful print
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return b'Good Job.' in stdout_output

    def should_abort(state):
        #Avoid this print
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return b'Try again.' in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]
        print(solution_state.posix.dumps(sys.stdin.fileno()))
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

## Symbolic Register Values

**When to use:** `scanf` consumed the input into registers (32-bit integers) and the built-in scanf model mis-parses the format. Start *after* the call and bind symbolic values to the registers yourself.

1. Disassemble to find an address right after the `scanf` call.
2. Create a `blank_state` at that address; register width is 32 bits for `eax/ebx/edx`.
3. Bind one `claripy.BVS` per register, explore with output predicates, then evaluate.

```python
# If a particular scanf format is modeled incorrectly, begin after the call
# and initialize the values expected by the following instructions.

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    # Address were you want to indicate the relation BitVector - registries
    start_address = 0x80488d1
    initial_state = project.factory.blank_state(addr=start_address)

    # Create Bit Vectors
    password0_size_in_bits = 32 # :integer
    password0 = claripy.BVS('password0', password0_size_in_bits)

    password1_size_in_bits = 32 # :integer
    password1 = claripy.BVS('password1', password1_size_in_bits)

    password2_size_in_bits = 32 # :integer
    password2 = claripy.BVS('password2', password2_size_in_bits)

    # Relate its vectors to the register values needed to reach an address
    initial_state.regs.eax = password0
    initial_state.regs.ebx = password1
    initial_state.regs.edx = password2

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        solution0 = solution_state.solver.eval(password0)
        solution1 = solution_state.solver.eval(password1)
        solution2 = solution_state.solver.eval(password2)

        # Aggregate and format the solutions you computed above, and then print
        # the full string. Pay attention to the order of the integers, and the
        # expected base (decimal, octal, hexadecimal, etc).
        solution = ' '.join(map('{:x}'.format, [ solution0, solution1, solution2 ])) # :string
        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

## Symbolic Stack Values

**When to use:** The scanf results live on the stack (typical for `scanf("%u %u")` into local variables). You must rebuild the frame layout manually since you start past the call.

1. Pick an address after `scanf` where the values are already in stack slots.
2. Reproduce the prologue: set `ebp = esp`.
3. Compute the offset from the target slot to `ebp` (e.g. `-8` means the first value sits at `ebp - 8`) and subtract that many bytes from `esp`.
4. Push the bitvectors in reverse order (last value pushed first ends up at the lowest address).

```python
# Put bit vectors in th stack to find out the vallue that stack position need to
# have to reach a rogram flow

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    # Go to some address after the scanf where values have already being set in the stack
    start_address = 0x8048697
    initial_state = project.factory.blank_state(addr=start_address)

    # Since we are starting after scanf, we are skipping this stack construction
    # step. To make up for this, we need to construct the stack ourselves. Let us
    # start by initializing ebp in the exact same way the program does.
    initial_state.regs.ebp = initial_state.regs.esp

    # In this case scanf("%u %u") is used, so 2 BVS are going to be needed
    password0 = claripy.BVS('password0', 32)
    password1 = claripy.BVS('password1', 32)

    # Now, in the address were you have stopped, check were are the scanf values saved
    # Then, substrack form the esp registry the needing padding to get to the
    # part of the stack were the scanf values are being saved and push the BVS
    # (see the image below to understan this -8)
    padding_length_in_bytes = 8 # :integer
    initial_state.regs.esp -= padding_length_in_bytes

    initial_state.stack_push(password0)
    initial_state.stack_push(password1)

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        solution0 = solution_state.solver.eval(password0)
        solution1 = solution_state.solver.eval(password1)

        solution = ' '.join(map(str, [ solution0, solution1 ]))
        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Verify the offset by checking the disassembly right before the stop address:

```bash
objdump -d ./binary | grep -B20 '8048697:'
```

## Symbolic Global Memory Values

**When to use:** The parsed input is copied into a global buffer (e.g. `scanf("%8s %8s %8s %8s")` writing into `.bss`/`.data`).

1. Find the buffer base and the per-item stride (here 8 bytes).
2. Create one 64-bit `BVS` per item (8 chars × 8 bits).
3. `store` each bitvector at its buffer address, explore, then evaluate with `cast_to=bytes`.

```python
import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    # Get an address after scanf, once the input has been saved in memory
    start_address = 0x8048606
    initial_state = project.factory.blank_state(addr=start_address)

    # The binary is calling scanf("%8s %8s %8s %8s").
    # So we need 4 BVS of size 8*8
    password0 = claripy.BVS('password0', 8*8)
    password1 = claripy.BVS('password1', 8*8)
    password2 = claripy.BVS('password2', 8*8)
    password3 = claripy.BVS('password3', 8*8)

    # Write the symbolic BVS in the memory positions
    password0_address = 0xa29faa0
    initial_state.memory.store(password0_address, password0)
    password1_address = 0xa29faa8
    initial_state.memory.store(password1_address, password1)
    password2_address = 0xa29fab0
    initial_state.memory.store(password2_address, password2)
    password3_address = 0xa29fab8
    initial_state.memory.store(password3_address, password3)

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        # Get the values the memory addresses should store
        solution0 = solution_state.solver.eval(password0,cast_to=bytes).decode()
        solution1 = solution_state.solver.eval(password1,cast_to=bytes).decode()
        solution2 = solution_state.solver.eval(password2,cast_to=bytes).decode()
        solution3 = solution_state.solver.eval(password3,cast_to=bytes).decode()

        solution = ' '.join([ solution0, solution1, solution2, solution3 ])

        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

## Symbolic Heap Values (malloc)

**When to use:** The program allocates the buffer with `malloc` and stores the pointer in a global; you cannot control the real heap address.

1. Start after the allocation/read.
2. Pick two unused fake heap addresses (e.g. `0x4444444`, `0x4444454`).
3. Write the fake pointer into the global pointer slot using `endness=project.arch.memory_endness`.
4. Store the bitvectors at the fake heap addresses.

```python
import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    # Get address after scanf
    start_address = 0x804869e
    initial_state = project.factory.blank_state(addr=start_address)

    # The binary is calling scanf("%8s %8s") so 2 BVS are needed.
    password0 = claripy.BVS('password0', 8*8)
    password1 = claripy.BVS('password0', 8*8)

    # Find a coupble of addresses that aren't used by the binary (like 0x4444444 & 0x4444454)
    # The address generated by mallosc is going to be saved in some address
    # Then, make that address point to the fake heap addresses were the BVS are going to be saved
    fake_heap_address0 = 0x4444444
    pointer_to_malloc_memory_address0 = 0xa79a118
    initial_state.memory.store(pointer_to_malloc_memory_address0, fake_heap_address0, endness=project.arch.memory_endness)
    fake_heap_address1 = 0x4444454
    pointer_to_malloc_memory_address1 = 0xa79a120
    initial_state.memory.store(pointer_to_malloc_memory_address1, fake_heap_address1, endness=project.arch.memory_endness)

    # Save the VBS in the new fake heap addresses created
    initial_state.memory.store(fake_heap_address0, password0)
    initial_state.memory.store(fake_heap_address1, password1)

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        solution0 = solution_state.solver.eval(password0,cast_to=bytes).decode()
        solution1 = solution_state.solver.eval(password1,cast_to=bytes).decode()

        solution = ' '.join([ solution0, solution1 ])

        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

## Symbolic File Contents

**When to use:** The secret is read from a file (`fopen`/`fread`) rather than stdin.

1. Start just before the file is opened, or after it is opened but before further mutation of the buffer.
2. Create a `BVS` sized `file_size * 8` and wrap it in `angr.storage.SimFile`.
3. Insert it into the state's filesystem under the exact filename the program opens.
4. Evaluate the bitvector with `cast_to=bytes`.

```python
#In this challenge a password is read from a file and we want to simulate its content

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    # Get an address just before opening the file with the symbolic content
    # Or at least when the file is not going to suffer more changes before being read
    start_address = 0x80488db
    initial_state = project.factory.blank_state(addr=start_address)

    # Specify the filena that is going to open
    # Note that in theory, the filename could be symbolic.
    filename = 'WCEXPXBW.txt'
    symbolic_file_size_bytes = 64

    # Create a bit-vector that will hold the symbolic file content
    password = claripy.BVS('password', symbolic_file_size_bytes * 8)

    # Create the simulated file with symbolic content
    password_file = angr.storage.SimFile(filename, content=password)

    # Add the symbolic file we created to the symbolic filesystem.
    initial_state.fs.insert(filename, password_file)

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        solution = solution_state.solver.eval(password,cast_to=bytes).decode()

        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Partially-symbolic files are expressed as a concatenation of constant and symbolic pieces:

```python
# Hello world, my name is John.
# ^ ^
# ^ address 0 ^ address 24 (count the number of characters)
# In order to represent this in memory, we would want to write the string to
# the beginning of the file:
#
# hello_txt_contents = claripy.BVV('Hello world, my name is John.', 30*8)
#
# Perhaps, then, we would want to replace John with a
# symbolic variable. We would call:
#
# name_bitvector = claripy.BVS('symbolic_name', 4*8)
#
# Then, after the program calls fopen('hello.txt', 'r') and then
# fread(buffer, sizeof(char), 30, hello_txt_file), the buffer would contain
# the string from the file, except four symbolic bytes where the name would
# be stored.
# (!)
```

## Manual Constraints to Avoid Branch Explosion

**When to use:** The program compares the input character-by-character against a reference (e.g. `check_equals_AABBCCDDEEFFGGHH`). Letting angr branch on each `if` costs 2^n states.

1. Locate the reference string and the buffer address in the binary.
2. Start the simulation at the point where the transformed input is stored, before the comparison loop.
3. Add one solver constraint per byte instead of branching.

```python
import angr
import claripy

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)
    initial_state = project.factory.entry_state()

    # Address where the transformed input already lives in memory
    start_address = 0x8048700
    state = project.factory.blank_state(addr=start_address)

    buffer_address = 0x804a054
    buffer_length = 16
    reference = b'AABBCCDDEEFFGGHH'

    loaded = state.memory.load(buffer_address, buffer_length)

    # Constrain byte-by-byte instead of letting angr branch on every character
    for i, ch in enumerate(reference):
        state.solver.add(loaded.get_byte(i) == ch)
```

## Veritesting Simulation Manager

**When to use:** Many similar branches must be merged; Veritesting keeps a state per equivalence class and typically finds the solution where plain `explore` stalls.

1. Build the simulation manager with `veritesting=True` on the factory, or add the technique explicitly.
2. Keep the same `find`/`avoid` predicates.

```python
import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    initial_state = project.factory.entry_state()

    simulation = project.factory.simgr(initial_state)
    # Set simulation technique
    simulation.use_technique(angr.exploration_techniques.Veritesting())

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())

        return 'Good Job.'.encode() in stdout_output # :boolean

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output # :boolean

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]
        print(solution_state.posix.dumps(sys.stdin.fileno()))
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Equivalent one-liner at manager construction:

```python
simulation = project.factory.simgr(initial_state, veritesting=True)
```

## Hook a Single Call Site

**When to use:** One expensive call (the check function) is the only obstacle; the rest of the program must still execute so the surrounding logic stays valid.

1. Disassemble and find the address of the `call` instruction and the length of that instruction.
2. Register a hook at that address with `length=` so angr skips exactly that instruction.
3. In the hook, load the compared bytes from memory and set the return value in `eax` as a symbolic `claripy.If`.

```python
# This level performs the following computations:
#
# 1. Get 16 bytes of user input and encrypt it.
# 2. Save the result of check_equals_AABBCCDDEEFFGGHH (or similar)
# 3. Get another 16 bytes from the user and encrypt it.
# 4. Check that it's equal to a predefined password.
#
# The ONLY part of this program that we have to worry about is #2. We will be
# replacing the call to check_equals_ with our own version, using a hook, since
# check_equals_ will run too slowly otherwise.

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    initial_state = project.factory.entry_state()

    # Hook the address of the call to hook indicating th length of the instruction (of the call)
    check_equals_called_address = 0x80486b8
    instruction_to_skip_length = 5
    @project.hook(check_equals_called_address, length=instruction_to_skip_length)
    def skip_check_equals_(state):
        #Load the input of the function reading direcly the memory
        user_input_buffer_address = 0x804a054
        user_input_buffer_length = 16
        user_input_string = state.memory.load(
            user_input_buffer_address,
            user_input_buffer_length
        )

        # Create a symbolic If expression that checks the string loaded from memory
        # return True (1) if not returns False (0) in eax
        check_against_string = 'XKSPZSJKJYQCQXZV'.encode() # :string

        state.regs.eax = claripy.If(
            user_input_string == check_against_string,
            claripy.BVV(1, 32),
            claripy.BVV(0, 32)
        )

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]
        solution = solution_state.posix.dumps(sys.stdin.fileno()).decode()
        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Get the exact call address and instruction length with:

```bash
objdump -d ./binary | grep -n 'call.*check_equals'
```

## Hook a Whole Function with a SimProcedure

**When to use:** The slow function is called from many places, or you want a reusable replacement that mirrors the original semantics.

1. Implement a subclass of `angr.SimProcedure` whose `run(self, ...)` receives the original arguments.
2. Load the data you need from `self.state.memory`, compare symbolically, and return a `claripy.If` of 32-bit values.
3. Register with `project.hook_symbol(name, Instance())`; use `project.hook(addr, Instance())` if the symbol is stripped.

```python
# Hook to the function called check_equals_WQNDNKKWAWOLXBAC

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    initial_state = project.factory.entry_state()

    # Define a class and a tun method to hook completelly a function
    class ReplacementCheckEquals(angr.SimProcedure):
        # This C code:
        #
        # int add_if_positive(int a, int b) {
        # if (a >= 0 && b >= 0) return a + b;
        # else return 0;
        # }
        #
        # could be simulated with python:
        #
        # class ReplacementAddIfPositive(angr.SimProcedure):
        # def run(self, a, b):
        # if a >= 0 and b >=0:
        # return a + b
        # else:
        # return 0
        #
        # run(...) receives the params of the hooked function
        def run(self, to_check, length):
            user_input_buffer_address = to_check
            user_input_buffer_length = length

            # Read the data from the memory address given to the function
            user_input_string = self.state.memory.load(
                user_input_buffer_address,
                user_input_buffer_length
            )

            check_against_string = 'WQNDNKKWAWOLXBAC'.encode()

            # Return 1 if equals to the string, 0 otherways
            return claripy.If(
                user_input_string == check_against_string,
                claripy.BVV(1, 32),
                claripy.BVV(0, 32)
            )

    # Hook the check_equals symbol. Angr automatically looks up the address
    # associated with the symbol. Alternatively, you can use 'hook' instead
    # of 'hook_symbol' and specify the address of the function. To find the
    # correct symbol, disassemble the binary.
    # (!)
    check_equals_symbol = 'check_equals_WQNDNKKWAWOLXBAC' # :string
    project.hook_symbol(check_equals_symbol, ReplacementCheckEquals())

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        solution = solution_state.solver.dumps(sys.stdin.fileno()).decode()
        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

## Custom scanf SimProcedure

**When to use:** angr's built-in `scanf` model mishandles a specific format (e.g. `"%u %u"`) or mis-parses widths. Replace only that call's behavior; the hook must return the number of successful conversions so the caller sees a consistent result.

Preconditions/limits: the hook bypasses real parsing — it does not model EOF, malformed input, or field-width truncation. Write the bitvectors directly to the destination addresses passed as arguments.

1. Subclass `angr.SimProcedure`; `run(self, format_string, param0, param1)` receives the format pointer and destination pointers.
2. Create one 32-bit `BVS` per conversion, `store` each into the destination memory.
3. Stash the bitvectors in `self.state.globals['solutions']` so the solver can retrieve them after exploration.
4. Return the conversion count (2 here).

```python
# Replace this one known scanf format, not scanf in general.

import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    initial_state = project.factory.entry_state()

    class ReplacementScanf(angr.SimProcedure):
        # The code uses: 'scanf("%u %u", ...)'
        def run(self, format_string, param0, param1):
            scanf0 = claripy.BVS('scanf0', 32)
            scanf1 = claripy.BVS('scanf1', 32)

            # Get the addresses from the params and store the BVS in memory
            scanf0_address = param0
            self.state.memory.store(scanf0_address, scanf0, endness=project.arch.memory_endness)
            scanf1_address = param1
            self.state.memory.store(scanf1_address, scanf1, endness=project.arch.memory_endness)

            # Now, we want to 'set aside' references to our symbolic values in the
            # globals plugin included by default with a state. You will need to
            # store multiple bitvectors. You can either use a list, tuple, or multiple
            # keys to reference the different bitvectors.
            self.state.globals['solutions'] = (scanf0, scanf1)
            return 2

    scanf_symbol = '__isoc99_scanf'
    project.hook_symbol(scanf_symbol, ReplacementScanf())

    simulation = project.factory.simgr(initial_state)

    def is_successful(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Good Job.'.encode() in stdout_output

    def should_abort(state):
        stdout_output = state.posix.dumps(sys.stdout.fileno())
        return 'Try again.'.encode() in stdout_output

    simulation.explore(find=is_successful, avoid=should_abort)

    if simulation.found:
        solution_state = simulation.found[0]

        # Grab whatever you set aside in the globals dict.
        stored_solutions = solution_state.globals['solutions']
        solution = ' '.join(map(str, map(solution_state.solver.eval, stored_solutions)))

        print(solution)
    else:
        raise Exception('Could not find the solution')

if __name__ == '__main__':
    main(sys.argv)
```

Confirm the mangled libc symbol name on the target:

```bash
nm -D ./binary | grep -i scanf
```

## Input-Controlled Instruction Pointer

**When to use:** Auditing for an input-driven indirect jump, a corrupted saved return address, or any path where the IP may be attacker-influenced.

Preconditions: a known target address (e.g. a `win`/`system` symbol) and stdin-driven input. An unconstrained state is a *lead*, not proof — angr can also produce unconstrained values from uninitialized memory or an inaccurate environment.

1. Model stdin symbolically with a fixed length equal to what the program can read.
2. Explore for states where `eip` is symbolic and has more than one candidate value.
3. Confirm the unconstrained bytes actually come from stdin (not from unmodeled memory), then constrain `eip` to the target address and solve.
4. Replay the recovered bytes against the real program. For PIE, resolve the target at runtime base before replaying; the solver alone does not defeat ASLR, stack canaries, or other mitigations.

```python
import angr
import claripy
import sys

def main(argv):
    path_to_binary = argv[1]
    project = angr.Project(path_to_binary)

    stdin_len = 64
    symbolic_stdin = claripy.BVS('stdin', stdin_len * 8)
    initial_state = project.factory.entry_state(
        stdin=angr.SimFile('/dev/stdin', content=symbolic_stdin)
    )

    simulation = project.factory.simgr(initial_state)

    def is_uncontrolled_ip(state):
        ip = state.regs.eip
        if not state.solver.symbolic(ip):
            return False
        return len(state.solver.eval_upto(ip, 2)) > 1

    simulation.explore(find=is_uncontrolled_ip)

    if not simulation.found:
        raise Exception('No input-controlled instruction pointer found')

    state = simulation.found[0]

    symbol = project.loader.find_symbol('win') or project.loader.find_symbol('system')
    if symbol is None:
        raise Exception('Target symbol not found')

    state.solver.add(state.regs.eip == symbol.rebased_addr)

    payload = state.solver.eval(symbolic_stdin, cast_to=bytes)
    print(payload)
```

Replay check:

```bash
python3 -c "import sys; sys.stdout.buffer.write(open('payload.bin','rb').read())" | ./binary
```

## Technique Selection Cheat Sheet

| Situation | Technique |
|---|---|
| Known success/failure address | Reach a Target Address |
| Only output strings known | Reach a Target Address by Output Predicate |
| Wrong `scanf` model, values in registers | Symbolic Register Values |
| Values on stack after `scanf` | Symbolic Stack Values |
| Values in a global buffer | Symbolic Global Memory Values |
| Values in a `malloc` buffer | Symbolic Heap Values (malloc) |
| Secret read from a file | Symbolic File Contents |
| Char-by-char comparison blows up | Manual Constraints to Avoid Branch Explosion |
| Still too many states | Veritesting Simulation Manager |
| One slow call | Hook a Single Call Site |
| Slow function used everywhere | Hook a Whole Function with a SimProcedure |
| `scanf` format unsupported | Custom scanf SimProcedure |
| Possible IP/ROP control | Input-Controlled Instruction Pointer |
