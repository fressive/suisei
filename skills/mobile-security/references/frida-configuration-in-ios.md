# iOS Frida Field Playbook

## Host Client Installation

**When to use:** Before any device work; the host client and the on-device server must be version-compatible.

1. Install the client and the Python bindings:

```
pip install frida-tools
pip install frida
```

2. Keep host `frida` and on-device `frida-server`/`frida-gadget` on the same major/minor version; mismatch yields `unable to connect` or `server version mismatch`.

## On-Device Server — Jailbroken Device

**When to use:** Device is jailbroken and you have root over SSH.

1. Open Cydia (or Sileo).
2. Navigate to **Manage → Sources → Edit → Add**.
3. Enter the source URL: `https://build.frida.re`
4. Open the newly added source, install the **Frida** package (frida-server).
5. Confirm the server runs on the device over SSH: `frida-server &`

## On-Device Gadget — Corellium or Non-Jailbroken Device

**When to use:** No jailbreak, or a Corellium instance where Cydia is unavailable.

1. Download the release matching your architecture from the Frida releases page: `frida-gadget-<version>-ios-universal.dylib.gz`.
2. Unpack it:

```
gunzip -k frida-gadget-<version>-ios-universal.dylib.gz
```

3. Copy the dylib to the location the Frida client asks for (Corellium):

```
cp frida-gadget-<version>-ios-universal.dylib /Users/<youruser>/.cache/frida/gadget-ios.dylib
```

4. For a non-jailbroken device, inject the gadget into the target IPA instead of relying on the server:
   - Add `FridaGadget.dylib` to the app bundle (`Payload/YourApp.app/Frameworks/`).
   - Declare it in `Payload/YourApp.app/Info.plist` under `LSLoadDylibs` (or use `DYLD_INSERT_LIBRARIES` with the bundle identifier).
   - Re-sign with a valid identity, then install:

```
codesign -f -s "iPhone Developer" Payload/YourApp.app
zip -qr resigned.ipa Payload
```

5. Confirm the client reaches the gadget (no USB pairing required for the gadget path):

```
frida-ls-devices
```

## Device and Process Enumeration

**When to use:** Verify connectivity before writing scripts; identify the bundle identifier for `-f`/`-p` flags.

1. List reachable devices:

```
frida-ls-devices
```

2. List running processes with identifiers and apps:

```
frida-ps -Uia
```

3. Attach to a single process by bundle identifier:

```
frida -U -f com.example.target -l /tmp/script.js
```

## Native Symbol Tracing

**When to use:** You need the exact native symbol (including Swift mangling) of a function that runs during a UI action.

1. Trace all exports whose name matches a pattern:

```
frida-trace -U -i "*log*"
```

2. Demangle Swift symbols in the trace stream:

```
frida-trace -U -i "*log*" | swift demangle
```

## Objective-C Method Tracing

**When to use:** Quick discovery of which Objective-C selectors a screen invokes.

1. Trace every method of every class:

```
frida-trace -U -m "*[* *]"
```

2. Trace methods matching a name within classes matching a prefix:

```
frida-trace -U -m "*[NE* *authentication*]"
```

3. To hook a short-lived plugin, start Frida with the plugin binary identifier so the process is selected before it exits:

```
frida-trace -U -W -m '*[* *]'
```

## Objective-C Class and Method Enumeration

**When to use:** Build an inventory of runtime classes/selectors before writing a targeted hook.

1. List all classes, optionally filtered (auto-complete is also available by running `frida -U` with no script):

```
// frida -U -l /tmp/script.js

var filterClass = "" // Leave empty to list all classes, or set to "NSString" for example

if (ObjC.available) {
var classCount = 0
var classList = []

for (var className in ObjC.classes) {
if (ObjC.classes.hasOwnProperty(className)) {
if (!filterClass || className.toLowerCase().includes(filterClass.toLowerCase())) {
classList.push(className)
classCount++
}
}
}

// Sort alphabetically for better readability
classList.sort()

console.log(`\n[*] Found ${classCount} classes matching '${filterClass || "all"}':\n`)
classList.forEach(function(name) {
console.log(name)
})
} else {
console.log("[!] Objective-C runtime is not available.")
}
```

2. List all methods of one class, filtered by name:

```
// frida -U -l /tmp/script.js

var specificClass = "NSURL" // Change to your target class
var filterMethod = "" // Leave empty to list all methods, or set to "init" for example

if (ObjC.available) {
if (ObjC.classes.hasOwnProperty(specificClass)) {
var methods = ObjC.classes[specificClass].$ownMethods
var filteredMethods = []

for (var i = 0; i < methods.length; i++) {
var m = methods[i]
if (!filterMethod || m.toLowerCase().includes(filterMethod.toLowerCase())) {
filteredMethods.push(m)
}
}

console.log(`\n[*] ${filteredMethods.length} methods on ${specificClass}:\n`)
filteredMethods.forEach(function(m) {
console.log(m)
})
} else {
console.log(`[!] Class ${specificClass} not found`)
}
} else {
console.log("[!] Objective-C runtime is not available.")
}
```

## Native Export Discovery and Direct Invocation

**When to use:** You need to call a native routine yourself (e.g. to exercise a parser) and must supply a valid first argument captured from a real call.

1. Resolve the export and enumerate alternatives on failure:

```
// Find the address of the function to call
const func_addr = Module.findExportByName(" ", " ")

if (!func_addr) {
console.log("[!] Function not found. Available exports:")
Module.enumerateExports(" ").slice(0, 10).forEach(function(exp) {
console.log(` ${exp.name} at ${exp.address}`)
})
throw new Error("Function not found")
}
```

2. Declare the wrapper with the real signature of the target (do not assume):

```
const func = new NativeFunction(
func_addr,
"void",
["pointer", "pointer", "pointer"],
{})
```

3. Capture a live argument instead of fabricating it, then call:

```
var arg0 = null
var attempt = 0
var maxAttempts = 100

Interceptor.attach(func_addr, {
onEnter: function (args) {
if (!arg0) {
arg0 = new NativePointer(args[0])
console.log(`[+] Captured arg0: ${arg0}`)
}
},
})

while (!arg0 && attempt < maxAttempts) {
attempt++
Thread.sleep(100)
}

if (!arg0) throw new Error("Never observed a call; cannot synthesize arg0")
```

## Objective-C Method Interception

**When to use:** Observe arguments/return values of authentication, storage, crypto, and network selectors.

1. Load the hook script:

```
// frida -U -l /tmp/hook-objc.js
```

2. Install the hook body:

```
function hookMethod(className, methodName) {
var hook = ObjC.classes[className][methodName]

if (!hook) {
console.log(`[!] Method ${className}.${methodName} not found`)
return
}

Interceptor.attach(hook.implementation, {
onEnter: function(args) {
console.log(`\n[*] Called: [${className} ${methodName}]`)

// args[0] is self, args[1] is _cmd (selector)
// Actual method arguments start at args[2]

try {
var selfObj = new ObjC.Object(args[0])
console.log(` self: ${selfObj}`)
} catch (e) {
console.log(` self: ${args[0]}`)
}

for (var i = 2; i < hook.argumentTypes.length + 1; i++) {
try {
console.log(` arg${i}: ${new ObjC.Object(args[i])}`)
} catch (e) {
console.log(` arg${i}: ${args[i]}`)
}
}
},
onLeave: function (retval) {
try {
console.log(` => ${retval}`)
} catch (e) {
console.log(` => ${retval}`)
}

// You can modify return value here
// retval.replace(ObjC.classes.NSString.stringWithString_("Hijacked!"))
}
})

console.log(`[+] Hooked: [${className} ${methodName}]`)
}
```

3. Enumerate the targets to hook:

```
if (ObjC.available) {
console.log("[*] Objective-C runtime available")

// Hook authentication methods
hookMethod("LoginViewController", "- authenticate:")
hookMethod("AuthManager", "- validatePassword:")

// Hook data storage methods
hookMethod("NSUserDefaults", "+ standardUserDefaults")
hookMethod("NSUserDefaults", "- setObject:forKey:")
hookMethod("NSUserDefaults", "- objectForKey:")

// Hook crypto methods
hookMethod("NSString", "- dataUsingEncoding:")

// Hook network methods
hookMethod("NSURLSession", "- dataTaskWithRequest:completionHandler:")

console.log("[+] All hooks installed successfully")
} else {
console.log("[!] Objective-C runtime not available")
}
```

## Objective-C Swizzling of Local Decisions

**When to use:** The app makes a purely client-side decision (auth flag, jailbreak probe, debug probe) that gates UI or local storage. This is a runtime-tampering technique on an authorized test device; it does not defeat server-side enforcement.

1. Install the swizzler:

```
// Replace method implementation entirely
function swizzleMethod(className, methodName, newImplementation) {
if (!ObjC.available) {
console.log("[!] Objective-C runtime not available")
return
}

var targetClass = ObjC.classes[className]
if (!targetClass) {
console.log(`[!] Class ${className} not found`)
return
}

var method = targetClass[methodName]
if (!method) {
console.log(`[!] Method ${methodName} not found in ${className}`)
return
}

var originalImpl = method.implementation

method.implementation = ObjC.implement(method, function(handle, selector) {
// handle is 'self', selector is the method selector
console.log(`[*] Swizzled method called: [${className} ${methodName}]`)

// Call custom logic
var result = newImplementation(handle, selector, arguments)

// Optionally call original
// var original = new NativeFunction(originalImpl, method.returnType, method.argumentTypes)
// return original(handle, selector, ...)

return result
})

console.log(`[+] Swizzled: [${className} ${methodName}]`)
}
```

2. Override the decision:

```
// Example: Always return true for authentication
swizzleMethod("AuthManager", "- isAuthenticated", function(self, sel) {
console.log("[!] Bypassing authentication check!")
return 1 // true
})
```

3. Suppress local integrity probes (class names vary per build — enumerate them first):

```
if (ObjC.available) {
var jailbreakMethods = [
["JailbreakDetector", "- isJailbroken"],
["SecurityChecker", "- checkJailbreak"],
["AntiDebug", "- isDebugged"]
]

jailbreakMethods.forEach(function(item) {
try {
swizzleMethod(item[0], item[1], function() {
console.log(`[!] Bypassing ${item[0]}.${item[1]}`)
return 0 // false
})
} catch (e) {
// Method doesn't exist, ignore
}
})
}
```

## LLDB Attach Over USB

**When to use:** You need a debugger attached on a jailbroken test device to inspect or override an anti-instrumentation decision that Frida alone cannot reach.

1. Forward SSH and start the remote debugger:

```
# Host: forward SSH, then start debugserver from the device shell
iproxy 2222 22 &
ssh root@localhost -p 2222
debugserver *:5678 --waitfor
```

2. Forward the debug port and connect:

```
# Host: in a second terminal
iproxy 1234 5678 &
lldb
(lldb) process connect connect://localhost:1234
```

3. If the application image is missing from the image list, continue or step out of the current startup frames until the relevant dylib is loaded; only then perform symbol lookup.

## Overriding an Anti-Instrumentation Return Value in LLDB

**When to use:** The app decides whether to continue based on a Bool returned by a detection helper. Requires a jailbroken device with debugserver and root.

1. Locate the detection helper in loaded images (LLDB regex lookup is case-sensitive):

```
(lldb) image lookup -rn 'Check' .debug.dylib
```

2. Break on the function, let it return, and overwrite the result before the caller consumes it:

```
(lldb) breakpoint set --name ' .systemSanityCheck'
(lldb) continue
(lldb) finish
(lldb) register write x0 0
(lldb) continue
```

3. Preconditions and caveats:
   - On arm64 the scalar return value is in `x0`; writing `0` changes the returned `Bool` to `false`. Confirm the architecture and the function signature first.
   - The change applies only to the live invocation; repeat it or script the breakpoint command if the check runs more than once.

## Swift Symbol Discovery and Hooking

**When to use:** You need to hook a Swift function whose source-level name you do not have.

1. Discover the mangled name by tracing during the relevant UI action:

```
frida-trace -U -i "*dummy*"
```

2. Resolve the symbol and dump argument registers at entry:

```
const mod = Module.load('FridaInTheMiddle.debug.dylib')
const fn = mod.findExportByName('$s16FridaInTheMiddle11ContentViewV13dummyFunction4flagySS_tF')

Interceptor.attach(fn, {
onEnter() {
console.log('x0:', this.context.x0)
console.log('x1:', this.context.x1)
}
})
```

3. Read the String payload (build-specific; validate before relying on it):

```
Interceptor.attach(fn, {
onEnter() {
const data = ptr(this.context.x1).add(32)
console.log(data.readUtf8String())
}
})
```

4. Preconditions: `x1 + 32` is **not** a stable Swift ABI rule. `String` has multiple representations (including small inline strings); compiler/runtime version or bridging can change register contents. Record `x0`/`x1`, inspect mapped memory and bounds, and validate the layout for the target build before dereferencing.

## Stalker Code Coverage Tracing

**When to use:** Map which basic blocks a function executes, to compare coverage between builds or to find untested paths.

1. Attach Stalker to the target function:

```
console.log("[*] Starting Stalker setup...")

const TARGET_MODULE = " "
const TARGET_FUNCTION = " "

const func_addr = Module.findExportByName(TARGET_MODULE, TARGET_FUNCTION)

if (!func_addr) {
console.log(`[!] Function '${TARGET_FUNCTION}' not found in module '${TARGET_MODULE}'`)
throw new Error("Target function not found")
}

console.log(`[+] Found target function at: ${func_addr}`)

var callCount = 0
var coverageMap = {}

Interceptor.attach(func_addr, {
onEnter: function (args) {
callCount++
console.log(`\n[*] Call #${callCount} - Message: ${args[2].readCString()}`)

// Follow the current thread
Stalker.follow(Process.getCurrentThreadId(), {
events: {
compile: true, // Only collect coverage for newly encountered blocks
},
onReceive: function (events) {
const bbs = Stalker.parse(events, {
stringify: false,
annotate: false,
})

// Track unique code blocks for coverage
var newBlocks = 0
bbs.flat().forEach(function(addr) {
var addrStr = addr.toString()
if (!coverageMap[addrStr]) {
coverageMap[addrStr] = true
newBlocks++
}
})

console.log(`[+] Executed ${bbs.flat().length} blocks (${newBlocks} new)`)
console.log(`[+] Total unique blocks covered: ${Object.keys(coverageMap).length}`)
},
},
},
onLeave: function (retval) {
Stalker.unfollow(Process.getCurrentThreadId())
Stalker.flush() // Important: flush all events before unfollow
Stalker.garbageCollect() // Clean up
},
})

console.log("[+] Stalker attached successfully. Waiting for function calls...")
```

2. Precondition: `follow()`/`unfollow()` per call is inefficient for fuzzing; keep the thread followed for the whole session when measuring coverage.

## fpicker Build Setup

**When to use:** You want in-process fuzzing with coverage feedback (AFL++ mode) instead of hand-rolled random payloads.

1. Get fpicker and the Frida devkit matching your Frida version (example: 16.1.4):

```
git clone https://github.com/ttdennis/fpicker
cd fpicker

wget https://github.com/frida/frida/releases/download/16.1.4/frida-core-devkit-16.1.4-[yourOS]-[yourarchitecture].tar.xz
# e.g. https://github.com/frida/frida/releases/download/16.1.4/frida-core-devkit-16.1.4-macos-arm64.tar.xz
tar -xf ./*tar.xz
cp libfrida-core.a libfrida-core-[yourOS].a #libfrida-core-macos.a
```

2. Build and install the mutation generator:

```
make fpicker-[yourOS] # fpicker-macos
# This generates ./fpicker

brew install radamsa
```

3. Prepare the filesystem layout:

```
# From inside fpicker clone
mkdir -p examples/target-app # Where the fuzzing script will be
mkdir -p examples/target-app/out # For code coverage and crashes
mkdir -p examples/target-app/in # For starting inputs

# Create at least 1 input for the fuzzer
echo Hello World > examples/target-app/in/0
```

## fpicker Harness Script

**When to use:** You must supply a harness that resolves the target symbol, captures a live first argument, and calls the function with mutated payloads.

1. Write `examples/target-app/myfuzzer.js`:

```
import { Fuzzer } from "../../harness/fuzzer.js"

class TargetAppFuzzer extends Fuzzer {
constructor() {
console.log("[*] TargetAppFuzzer: Initializing fuzzer...")

const TARGET_MODULE = " " // The binary/library name (e.g., "MyApp" or "libcrypto.dylib")
const TARGET_FUNCTION = " " // The exported function name to fuzz (e.g., "process_input")
const CAPTURE_TIMEOUT = 30 // Seconds to wait for capturing function arguments

console.log(`[*] Looking for function '${TARGET_FUNCTION}' in module '${TARGET_MODULE}'...`)
var target_addr = Module.findExportByName(TARGET_MODULE, TARGET_FUNCTION)

if (!target_addr) {
console.log(`[!] Function not found. Available exports from ${TARGET_MODULE}:`)
Module.enumerateExports(TARGET_MODULE).slice(0, 10).forEach(function(exp) {
console.log(` - ${exp.name}`)
})
throw new Error(`Function '${TARGET_FUNCTION}' not found`)
}

console.log(`[+] Found target function at: ${target_addr}`)

// Signature: void function_name(pointer arg0, pointer arg1, pointer arg2)
// Adjust the return type and argument types to match your target function
var target_func = new NativeFunction(
target_addr,
"void", // Return type
["pointer", "pointer", "pointer"], // Argument types
{}
)

super(TARGET_MODULE, target_addr, target_func)
this.target_addr = target_addr

this.fuzzCount = 0
this.crashCount = 0
this.startTime = Date.now()

this.tag = Memory.allocUtf8String("FUZZ_TAG")
console.log("[+] Allocated tag argument")

var captured_ptr = null
var attempts = 0
var maxAttempts = CAPTURE_TIMEOUT * 10 // Checking every 100ms

console.log(`[*] Waiting up to ${CAPTURE_TIMEOUT}s to capture first argument...`)
console.log("[*] Please trigger the target function in the app!")

var interceptor = Interceptor.attach(this.target_addr, {
onEnter: function (args) {
if (!captured_ptr) {
captured_ptr = new NativePointer(args[0])
console.log(`[+] Captured first argument: ${captured_ptr}`)

try {
if (args[1]) console.log(`[*] Arg 1: ${args[1].readCString()}`)
if (args[2]) console.log(`[*] Arg 2: ${args[2].readCString()}`)
} catch (e) {
console.log("[*] Could not read string arguments (might not be strings)")
}
}
},
})

while (!captured_ptr && attempts < maxAttempts) {
attempts++
Thread.sleep(100)
}

if (!captured_ptr) {
throw new Error("Failed to capture first argument")
}

console.log("[+] First argument captured. Fuzzer ready.")
}
}

cleanup() {
var elapsed = ((Date.now() - this.startTime) / 1000).toFixed(2)
console.log(`\n[*] Fuzzing session complete:`)
console.log(` - Total iterations: ${this.fuzzCount}`)
console.log(` - Total crashes: ${this.crashCount}`)
console.log(` - Duration: ${elapsed}s`)
console.log(` - Average rate: ${(this.fuzzCount / elapsed).toFixed(2)} exec/s`)
}
}

console.log("[*] Creating fuzzer instance...")
const f = new TargetAppFuzzer()
rpc.exports.fuzzer = f

if (f.cleanup) {
rpc.exports.cleanup = f.cleanup.bind(f)
}
```

2. Compile the harness:

```
# From inside fpicker clone
# Compile from "myfuzzer.js" to "harness.js"
frida-compile examples/target-app/myfuzzer.js -o harness.js
```

## fpicker Execution Modes

**When to use:** Launch the fuzzer against the device over USB and collect coverage/crashes.

1. Active fuzzing with the radamsa mutator:

```
fpicker -v --fuzzer-mode active -e attach -p -D usb \
-o examples/target-app/out/ -i examples/target-app/in/ -f harness.js \
--standalone-mutator cmd --mutator-command "radamsa"
```

2. AFL++ mode for coverage-guided fuzzing:

```
fpicker -v --fuzzer-mode afl -e attach -p -D usb \
-o examples/target-app/out/ -i examples/target-app/in/ -f harness.js
```

3. Collect results:

```
# You can find code coverage and crashes in examples/target-app/out/
# Check crashes: ls -la examples/target-app/out/crashes/
# Check coverage: ls -la examples/target-app/out/coverage/
```

4. Known limitation: the harness does not restart the app or restore its state after each payload, so a crash or corrupted state can cascade into false positives on later inputs. Frida also intercepts iOS exception signals, so a crash seen through Frida may not produce a normal iOS crash report.

## Crash Monitoring and App Restart Loop

**When to use:** You need per-iteration isolation so one corrupted run does not invalidate the rest of the session.

1. Extend the harness with an exception handler and dangerous-function hooks:

```
import { Fuzzer } from "../../harness/fuzzer.js"

class AdvancedFuzzer extends Fuzzer {
constructor() {
console.log("[*] Advanced Fuzzer: Initializing with crash monitoring...")

const TARGET_MODULE = " "
const TARGET_FUNCTION = " "

var target_addr = Module.findExportByName(TARGET_MODULE, TARGET_FUNCTION)
if (!target_addr) {
throw new Error(`Function '${TARGET_FUNCTION}' not found`)
}

var target_func = new NativeFunction(target_addr, "void", ["pointer", "pointer", "pointer"], {})
super(TARGET_MODULE, target_addr, target_func)

this.setupCrashMonitoring()
this.setupSignalHandlers()

this.captured_ptr = this.captureArgument(target_addr, 0)
this.tag = Memory.allocUtf8String("FUZZ")

console.log("[+] Advanced fuzzer ready with crash monitoring enabled")
}

setupCrashMonitoring() {
Process.setExceptionHandler(function(details) {
console.log("\n[!!!] CRASH DETECTED [!!!]")
console.log(`[!] Type: ${details.type}`) // e.g. "access-violation"
console.log(`[!] Address: ${details.address}`)
console.log(`[!] Memory operation: ${details.memory ? details.memory.operation : 'N/A'}`)

if (details.context) {
console.log("[!] Registers:")
Object.keys(details.context).slice(0, 8).forEach(function(reg) {
console.log(` ${reg}: ${details.context[reg]}`)
})
}

console.log("[!] Backtrace:")
Thread.backtrace(details.context, Backtracer.ACCURATE)
.map(DebugSymbol.fromAddress)
.slice(0, 10)
.forEach(function(symbol, idx) {
console.log(` ${idx}: ${symbol}`)
})

// Return false to let iOS handle the crash (generates crash report)
// Return true to suppress the crash and continue (dangerous - app in undefined state)
return false
})
}

setupSignalHandlers() {
var crashFuncs = [
"abort", // Explicit abort() call
"__stack_chk_fail", // Stack canary check failed (buffer overflow)
"__assert_rtn", // Assertion failure
"malloc", // Memory allocation
"free", // Memory deallocation
"memcpy", // Memory copy
"strcpy" // String copy
]

crashFuncs.forEach(function(funcName) {
try {
var addr = Module.findExportByName(null, funcName)
if (addr) {
Interceptor.attach(addr, {
onEnter: function(args) {
if (funcName === "abort" || funcName === "__stack_chk_fail" || funcName === "__assert_rtn") {
console.log(`[!] ${funcName} called - potential crash imminent!`)
console.log("[!] Backtrace:")
Thread.backtrace(this.context, Backtracer.ACCURATE)
.map(DebugSymbol.fromAddress)
.slice(0, 5)
.forEach(function(s) { console.log(` ${s}`) })
}
}
})
}
} catch (e) {
// Function not available on this platform, skip it
}
})
}

captureArgument(addr, argIndex, timeout = 30) {
var captured = null
var attempts = 0
var maxAttempts = timeout * 10 // Check every 100ms

console.log(`[*] Capturing argument ${argIndex}...`)
console.log("[*] Trigger the function in the app to capture its arguments")

var hook = Interceptor.attach(addr, {
onEnter: function(args) {
if (!captured && args[argIndex]) {
captured = new NativePointer(args[argIndex])
console.log(`[+] Captured arg[${argIndex}]: ${captured}`)
}
}
})

while (!captured && attempts < maxAttempts) {
attempts++
Thread.sleep(100)
}

if (!captured) {
throw new Error(`Failed to capture argument ${argIndex} within ${timeout}s`)
}

return captured
}
}

const fuzzer = new AdvancedFuzzer()
rpc.exports.fuzzer = fuzzer
```

2. Compile and wrap fpicker in a restart loop:

```
# Compile the advanced fuzzer
frida-compile examples/target-app/advanced-fuzzer.js -o harness-advanced.js
```

```
# Run with automatic restart on crash using a wrapper script
cat > fuzz-with-restart.sh <<'EOF'
#!/bin/bash
OUTPUT_DIR="examples/target-app/out"
INPUT_DIR="examples/target-app/in"
HARNESS="harness-advanced.js"
APP_NAME="YourApp"

while true; do
echo "[*] Starting fuzzing session at $(date)"

fpicker -v --fuzzer-mode active -e attach -p "$APP_NAME" -D usb \
-o "$OUTPUT_DIR" -i "$INPUT_DIR" -f "$HARNESS" \
--standalone-mutator cmd --mutator-command "radamsa"

EXIT_CODE=$?
echo "[!] Fuzzer exited with code $EXIT_CODE"

if [ $EXIT_CODE -ne 0 ]; then
echo "[*] Crash detected, saving crash info..."
echo "Crash at $(date)" >> "$OUTPUT_DIR/crash_log.txt"

killall "$APP_NAME" 2>/dev/null
sleep 2

echo "[*] Restarting app..."
frida -U -f "$APP_NAME" --no-pause &
sleep 3
else
echo "[*] Fuzzing session completed normally"
break
fi
done
EOF

chmod +x fuzz-with-restart.sh
./fuzz-with-restart.sh
```

## Standalone Payload Fuzzer (No fpicker)

**When to use:** Quick feasibility check that a function is fuzzable, without building the fpicker toolchain.

1. Write `simple-fuzzer.js`:

```
// Usage: frida -U -l simple-fuzzer.js
console.log("[*] Simple Fuzzer starting...")

const TARGET_MODULE = " " // Your app's main binary name
const TARGET_FUNCTION = " " // The function to fuzz
const ITERATIONS = 1000
const MAX_PAYLOAD_SIZE = 1024

function bytesToBuffer(bytes) {
var buffer = new ArrayBuffer(bytes.length)
var view = new Uint8Array(buffer)
for (var i = 0; i < bytes.length; i++) {
view[i] = bytes[i]
}
return buffer
}

function stringToBytes(str) {
var bytes = []
for (var i = 0; i < str.length; i++) {
var c = str.charCodeAt(i)
if (c < 256) {
bytes.push(c)
} else {
bytes.push((c >> 8) & 0xff, c & 0xff)
}
}
return bytes
}

// Mutation strategies
function generatePayload(seed) {
var strategies = [
// Strategy 1: Random ASCII
function() {
var len = Math.floor(Math.random() * MAX_PAYLOAD_SIZE)
var s = ""
for (var i = 0; i < len; i++) {
s += String.fromCharCode(32 + Math.floor(Math.random() * 95))
}
return { type: "string", value: s, description: "Random ASCII" }
},

// Strategy 2: Format string specifiers
function() {
return { type: "string", value: "%s%s%s%n%p%x%08x", description: "Format string" }
},

// Strategy 3: Integer overflow values
function() {
return { type: "binary", value: bytesToBuffer([0xff, 0xff, 0xff, 0xff, 0x7f, 0xff, 0xff, 0xff]), description: "Integer overflow" }
},

// Strategy 4: SQL-ish injection
function() {
return { type: "string", value: "' OR '1'='1", description: "SQL injection" }
},

// Strategy 5: Script injection
function() {
return { type: "string", value: "<script>alert(1)</script>", description: "XSS payload" }
},

// Strategy 6: Path traversal
function() {
return { type: "string", value: "../../../etc/passwd", description: "Path traversal" }
},

// Strategy 7: Invalid Unicode sequences
function() {
return {
type: "binary",
value: bytesToBuffer([0x00, 0xef, 0xff, 0xed, 0xa0, 0x80]),
description: "Invalid Unicode"
}
},

// Strategy 8: Extremely long repeated input
function() {
return { type: "string", value: seed.repeat(100), description: "Repeated seed" }
},

// Strategy 9: Null byte injection
function() {
return {
type: "binary",
value: bytesToBuffer(stringToBytes(seed).concat([0, 0, 0, 0])),
description: "Null byte injection"
}
},

// Strategy 10: Completely random bytes (binary payload)
function() {
var len = Math.floor(Math.random() * MAX_PAYLOAD_SIZE)
var bytes = []
for (var i = 0; i < len; i++) {
bytes.push(Math.floor(Math.random() * 256))
}
return { type: "binary", value: bytesToBuffer(bytes), description: "Random bytes" }
}
]

var s = strategies[Math.floor(Math.random() * strategies.length)]
return s()
}
```

2. Implement the iteration loop and invocation:

```
var target_addr = Module.findExportByName(TARGET_MODULE, TARGET_FUNCTION)
if (!target_addr) {
throw new Error(`Function '${TARGET_FUNCTION}' not found in ${TARGET_MODULE}`)
}

var target_func = new NativeFunction(target_addr, "void", ["pointer", "pointer", "pointer"], {})

var captured_ptr = null
Interceptor.attach(target_addr, {
onEnter: function(args) {
if (!captured_ptr) captured_ptr = new NativePointer(args[0])
}
})

console.log("[*] Trigger the target function in the app to capture arguments...")
var wait = 0
while (!captured_ptr && wait < 300) {
wait++
Thread.sleep(100)
}
if (!captured_ptr) throw new Error("Could not capture arguments")

var tag = Memory.allocUtf8String("FUZZ")
var crashes = 0

for (var i = 0; i < ITERATIONS; i++) {
var payload = generatePayload("seed" + i)
var len = payload.type === "string" ? payload.value.length : payload.value.byteLength
if (len > 1024 * 1024) {
console.log(`[!] Payload too large: ${len} bytes, skipping`)
continue
}

var payload_mem = Memory.alloc(len + 1)
if (payload.type === "string") {
payload_mem.writeUtf8String(payload.value)
} else {
var bytes = new Uint8Array(payload.value)
payload_mem.writeByteArray(bytes)
}
payload_mem.add(len).writeU8(0)

try {
target_func(captured_ptr, tag, payload_mem)
} catch (e) {
crashes++
console.log(`[!] Crash on iteration ${i}: ${e.message}`)
console.log(`[!] Payload: ${payload.description}`)
}
}

if (crashes > 0) {
console.log(`\n[!] Found ${crashes} crashes!`)
console.log(`[*] Check iOS crash logs at:`)
console.log(` /private/var/mobile/Library/Logs/CrashReporter/`)
}
```

3. Run it:

```
frida -U -l simple-fuzzer.js
```

## Fuzzing Hygiene Checklist

**When to use:** Before trusting a fuzzing result.

| Practice | Command / action |
|---|---|
| Start with a small, well-formed corpus | 3–5 seed files in `examples/target-app/in/` |
| Monitor memory growth | `Process.enumerateRanges()` between iterations |
| Save interesting crashes | check `/var/mobile/Library/Logs/CrashReporter/` frequently |
| Prefer coverage feedback | `fpicker --fuzzer-mode afl` |
| Detect hangs, not just crashes | add a `setTimeout` watchdog around each call |
| Reset state between iterations | restart the app via `frida -U -f <bundle-id> --no-pause` |
| Combine mutation strategies | random + format-string + grammar-based |
| Log systematically | persist every crash-inducing input and its seed |

## System Logs and Crash Reports

**When to use:** You need the crash reason for a Frida-observed fault, or private (redacted) log fields.

1. Stream device logs:

```
idevicesyslog
```

2. Some log fields are redacted as `<private>`. Enable private data with an Apple bug-reporting profile, or locally:

```
vim /Library/Preferences/Logging/com.apple.system.logging.plist

Enable-Private-Data

killall -9 logd
```

3. Locate crash reports:

| Platform | Location |
|---|---|
| iOS (device filesystem) | `/private/var/mobile/Library/Logs/CrashReporter/` |
| iOS (Settings UI) | Settings → Privacy → Analytics & Improvements → Analytics Data |
| macOS | `/Library/Logs/DiagnosticReports/`, `~/Library/Logs/DiagnosticReports` |

4. Precondition: iOS keeps only 25 crash reports per app; delete older ones or iOS stops recording new ones.

## Memory Inspection and Patching

**When to use:** Locate secrets/tokens in the process address space, verify what a hook actually changed, or patch a flag in memory.

1. Load the memory toolkit:

```
// frida -U -l /tmp/memory-scan.js
console.log("[*] Memory scanning and manipulation tools loaded")
```

2. Implement scanning, dumping, patching, watching, and module enumeration:

```
function findString(searchString) {
console.log(`[*] Searching for: "${searchString}"`)
var results = []

Process.enumerateRanges('r--').forEach(function(range) {
try {
Memory.scan(range.base, range.size, searchString, {
onMatch: function(address, size) {
results.push(address)
console.log(`[+] Found at: ${address}`)
try {
var context = address.readUtf8String(50)
console.log(` Context: "${context}"`)
} catch (e) {}
},
onComplete: function() {}
})
} catch (e) {
// Range not readable
}
})

console.log(`[*] Found ${results.length} occurrences`)
return results
}

function findBytes(pattern) {
console.log(`[*] Searching for byte pattern: ${pattern}`)
var results = []

Process.enumerateRanges('r--').forEach(function(range) {
try {
Memory.scan(range.base, range.size, pattern, {
onMatch: function(address, size) {
results.push(address)
console.log(`[+] Found at: ${address}`)
var bytes = address.readByteArray(16)
console.log(` Bytes: ${hexdump(bytes, { length: 16 })}`)
},
onComplete: function() {}
})
} catch (e) {}
})

return results
}

function dumpMemory(address, size) {
try {
var addr = ptr(address)
var data = addr.readByteArray(size)
console.log(hexdump(data, { offset: 0, length: size, header: true, ansi: true }))
return data
} catch (e) {
console.log(`[!] Failed to read memory: ${e.message}`)
return null
}
}

function patchMemory(address, bytes) {
try {
var addr = ptr(address)
var original = addr.readByteArray(bytes.length)
console.log("[*] Original bytes:")
console.log(hexdump(original))

addr.writeByteArray(bytes)
console.log("[+] Memory patched successfully")
console.log("[*] New bytes:")
console.log(hexdump(addr.readByteArray(bytes.length)))

return true
} catch (e) {
console.log(`[!] Failed to patch memory: ${e.message}`)
return false
}
}

function watchMemory(address, size) {
var addr = ptr(address)
var original = addr.readByteArray(size)

console.log(`[*] Watching ${size} bytes at ${address}`)

setInterval(function() {
var current = addr.readByteArray(size)
if (JSON.stringify(original) !== JSON.stringify(current)) {
console.log(`[!] Memory changed at ${address}`)
console.log("[*] Old:")
console.log(hexdump(original, { length: Math.min(size, 64) }))
console.log("[*] New:")
console.log(hexdump(current, { length: Math.min(size, 64) }))
original = current
}
}, 1000)
}

function enumerateModules() {
console.log("\n[*] Loaded modules:")
Process.enumerateModules().forEach(function(module) {
console.log(`\n ${module.name}`)
console.log(` Base: ${module.base}`)
console.log(` Size: ${module.size}`)
console.log(` Path: ${module.path}`)
})
}

function findPointers(targetAddress) {
var target = ptr(targetAddress)
var results = []

console.log(`[*] Searching for pointers to ${target}`)

Process.enumerateRanges('r--').forEach(function(range) {
try {
Memory.scan(range.base, range.size, target.toString().slice(2), {
onMatch: function(address, size) {
results.push(address)
console.log(`[+] Pointer found at: ${address}`)
},
onComplete: function() {}
})
} catch (e) {}
})

return results
}
```

3. Patch in place and verify:

```
var hit = findString("Bearer ")[0]
if (hit) {
patchMemory(hit, [0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41])
watchMemory(hit, 32)
}
enumerateModules()
```

4. Preconditions: the target range must be writable (`r--` ranges are scanned for search, `rw`/`rwx` are required for `writeByteArray`); patch only on an authorized test device and only where the running state permits it (code pages may be signed and re-verified by the OS).
