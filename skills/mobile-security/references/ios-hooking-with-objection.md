# iOS Hooking with Objection — Field Playbook

## Preconditions

| Requirement | Detail |
|---|---|
| Device | Jailbroken iOS device (root + `frida-server` running), or non-jailbroken with a re-signed app containing the Frida Gadget |
| Host tooling | `objection`, `frida`, `frida-ps`, `frida-trace` on the operator workstation |
| Gadget mode | `--gadget` only works on non-jailbroken devices; app must be re-signed with `frida-gadget` and the gadget config set to `wait`/`listen` mode |
| Transport | USB connection trusted (`idevice_id -l` returns the UDID); `-d` selects the first attached device |
| Target | Bundle identifier resolved first, e.g. `com.example.app` or the on-disk `.app` bundle name (`iGoat-Swift`, `OWASP.iGoat-Swift`) |
| Agent mode | `explore` starts an interactive Objection REPL; every `ios hooking` command below is typed inside that REPL |

Confirm the device and target are visible before hooking:

```
frida-ps -Uia
```

## Attach an Objection session

**When to use:** First step of any runtime inspection; required before every enumeration or hooking command below.

1. Start the session against a running process (attach) or a bundle name (spawn):

```
objection -d --gadget "iGoat-Swift" explore
objection -d --gadget "OWASP.iGoat-Swift" explore
```

2. Alternative attach forms once the target is running on the device:

```
objection -d -n "iGoat-Swift" explore
objection -d -F com.example.app explore
```

3. Verify the session sees the app process before typing any command:

```
frida-ps -Uia
```

## Enumerate local app paths

**When to use:** You need the sandbox path to read/write files (plists, keychain-adjacent data, `Documents`) directly on device.

1. In the Objection REPL, print the environment:

```
env
```

2. Read the returned `BundlePath`, `CachesDirectory`, `DocumentDirectory`, `LibraryDirectory` values:

```
Name Path
----------------- -----------------------------------------------------------------------------------------------
BundlePath /private/var/containers/Bundle/Application/179A6E8B-E7A8-476E-BBE3-B9300F546068/iGoat-Swift.app
CachesDirectory /var/mobile/Containers/Data/Application/A079DF84-726C-4AEA-A194-805B97B3684A/Library/Caches
DocumentDirectory /var/mobile/Containers/Data/Application/A079DF84-726C-4AEA-A194-805B97B3684A/Documents
LibraryDirectory /var/mobile/Containers/Data/Application/A079DF84-726C-4AEA-A194-805B97B3684A/Library
```

## Enumerate bundles, frameworks, and modules

**When to use:** Build an attack-surface map: third-party SDK versions, custom frameworks, and native libraries tell you which parsers, crypto, and network stacks to target.

| Command | Returns |
|---|---|
| `ios bundles list_bundles` | Executable, bundle id, version, path for every bundle (app + system extensions) |
| `ios bundles list_frameworks` | External frameworks linked by the app, with bundle id and version |
| `memory list modules` | Loaded modules in process memory with base address, size, path |
| `memory list exports <module>` | Exported symbols of a loaded module with addresses |

1. List all bundles and record the app's version:

```
ios bundles list_bundles
```

```
Executable Bundle Version Path
------------ -------------------- --------- -------------------------------------------
iGoat-Swift OWASP.iGoat-Swift 1.0 ...8-476E-BBE3-B9300F546068/iGoat-Swift.app
AGXMetalA9 com.apple.AGXMetalA9 172.18.4 ...tem/Library/Extensions/AGXMetalA9.bundle
```

2. List external frameworks and note SDK versions (dependency CVE matching):

```
ios bundles list_frameworks
```

```
Executable Bundle Version Path
------------------------------ -------------------------------------------- ---------- -------------------------------------------
ReactCommon org.cocoapods.ReactCommon 0.61.5 ...tle.app/Frameworks/ReactCommon.framework
FBReactNativeSpec org.cocoapods.FBReactNativeSpec 0.61.5 ...p/Frameworks/FBReactNativeSpec.framework
RCTAnimation org.cocoapods.RCTAnimation 0.61.5 ...le.app/Frameworks/RCTAnimation.framework
DoubleConversion org.cocoapods.DoubleConversion 1.1.6 ...pp/Frameworks/DoubleConversion.framework
react_native_config org.cocoapods.react-native-config 0.12.0 ...Frameworks/react_native_config.framework
react_native_netinfo org.cocoapods.react-native-netinfo 4.4.0 ...rameworks/react_native_netinfo.framework
PureLayout org.cocoapods.PureLayout 3.1.5 ...ttle.app/Frameworks/PureLayout.framework
GoogleUtilities org.cocoapods.GoogleUtilities 6.6.0 ...app/Frameworks/GoogleUtilities.framework
RNCClipboard org.cocoapods.RNCClipboard 1.5.1 ...le.app/Frameworks/RNCClipboard.framework
RNGestureHandler org.cocoapods.RNGestureHandler 1.6.1 ...pp/Frameworks/RNGestureHandler.framework
[..]
```

3. List loaded modules (confirms what is actually resident, including injected libs):

```
memory list modules
```

```
Name Base Size Path
----------------------------------- ----------- ------------------- ------------------------------------------------------------------------------
iGoat-Swift 0x104ffc000 2326528 (2.2 MiB) /private/var/containers/Bundle/Application/179A6E8B-E7A8-476E-BBE3-B9300F54...
SubstrateBootstrap.dylib 0x105354000 16384 (16.0 KiB) /usr/lib/substrate/SubstrateBootstrap.dylib
SystemConfiguration 0x1aa842000 495616 (484.0 KiB) /System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguratio...
libc++.1.dylib 0x1bdcfd000 368640 (360.0 KiB) /usr/lib/libc++.1.dylib
libz.1.dylib 0x1efd3c000 73728 (72.0 KiB) /usr/lib/libz.1.dylib
libsqlite3.dylib 0x1c267f000 1585152 (1.5 MiB) /usr/lib/libsqlite3.dylib
Foundation 0x1ab550000 2732032 (2.6 MiB) /System/Library/Frameworks/Foundation.framework/Foundation
libobjc.A.dylib 0x1bdc64000 233472 (228.0 KiB) /usr/lib/libobjc.A.dylib
[..]
```

4. Dump exports of the app binary (recover C/C++ API surface, e.g. crypto or sync engines):

```
memory list exports iGoat-Swift
```

```
Type Name Address
-------- -------------------------------------------------------------------------------------------------------------------------------------- -----------
variable _mh_execute_header 0x104ffc000
function _mdictof 0x10516cb88
function _ZN9couchbase6differ10BaseDifferD2Ev 0x10516486c
function _ZN9couchbase6differ10BaseDifferD1Ev 0x1051648f4
function _ZN9couchbase6differ10BaseDifferD0Ev 0x1051648f8
function _ZN9couchbase6differ10BaseDiffer5setupEmm 0x10516490c
function _ZN9couchbase6differ10BaseDiffer7computeEmmj 0x105164ad8
function _ZN9couchbase6differ10BaseDiffer9addChangeENS0_6ChangeE 0x105164fa8
variable _ZTSN9couchbase6differ10BaseDifferE 0x1051d94f0
variable _ZTVN9couchbase6differ10BaseDifferE 0x10523c0a0
[..]
```

## Enumerate Objective-C classes

**When to use:** Locate the class that implements a security check, token/crypto handling, or storage before deciding what to hook.

1. Dump every class in the process:

```
ios hooking list classes
```

```
AAAbsintheContext
AAAbsintheSigner
AAAbsintheSignerContextCache
AAAcceptedTermsController
AAAccount
AAAccountManagementUIResponse
AAAccountManager
AAAddEmailUIRequest
AAAppleIDSettingsRequest
AAAttestationSigner
[...]
```

2. Search classes with a string tied to the app (product name, bundle id, module prefix) to isolate first-party classes from OS/App Store frameworks:

```
ios hooking search classes iGoat
```

```
iGoat_Swift.CoreDataHelper
iGoat_Swift.RCreditInfo
iGoat_Swift.SideContainmentSegue
iGoat_Swift.CenterContainmentSegue
iGoat_Swift.KeyStorageServerSideVC
iGoat_Swift.HintVC
iGoat_Swift.BinaryCookiesExerciseVC
iGoat_Swift.ExerciseDemoVC
iGoat_Swift.PlistStorageExerciseViewController
iGoat_Swift.CouchBaseExerciseVC
iGoat_Swift.MemoryManagementVC
[...]
```

## Enumerate class methods

**When to use:** Identify the exact selector (including colons) you will hook or force a return value on.

1. List all methods of one class:

```
ios hooking list class_methods iGoat_Swift.RCreditInfo
```

```
- cvv
- setCvv:
- setName:
- .cxx_destruct
- name
- cardNumber
- init
- initWithValue:
- setCardNumber:
```

2. Search all methods by substring across the process (fastest way to find a sensitive selector):

```
ios hooking search methods cvv
```

```
[AMSFinanceVerifyPurchaseResponse + _dialogRequestForCVVFromPayload:verifyType:]
[AMSFinanceVerifyPurchaseResponse - _handleCVVDialogResult:shouldReattempt:]
[AMSFinanceVerifyPurchaseResponse - _runCVVRequestForCode:error:]
[iGoat_Swift.RCreditInfo - cvv]
[iGoat_Swift.RCreditInfo - setCvv:]
[iGoat_Swift.RealmExerciseVC - creditCVVTextField]
[iGoat_Swift.DeviceLogsExerciseVC - cvvTextField]
[iGoat_Swift.CloudMisconfigurationExerciseVC - cvvTxtField]
```

## Hook a class

**When to use:** You want runtime visibility into every call into a class (arguments and return values) without writing Frida code.

1. Watch all methods of the class:

```
ios hooking watch class iGoat_Swift.PlistStorageExerciseViewController
```

2. Trigger the relevant UI flow in the app; arguments and return values are logged as the methods execute.

## Hook a single method

**When to use:** Trace one decision point or data path; `--dump-args`, `--dump-return`, `--dump-backtrace` reveal inputs, outputs, and the call stack.

1. Hook one selector with full dumps:

```
ios hooking watch method "-[iGoat_Swift.BinaryCookiesExerciseVC verifyItemPressed]" --dump-args --dump-backtrace --dump-return
```

2. Reproduce the action in the app and read the logged arguments/return/backtrace.

## Force a return value

**When to use:** Bypass a boolean gate, license check, biometric/pin confirmation, or "is valid" predicate. Only affects the hooked instance in the live process.

1. Override a boolean result:

```
ios hooking set return_value "-[iGoat_Swift.BinaryCookiesExerciseVC verifyItemPressed]" false
```

2. Re-run the guarded action in the app to confirm the bypass.

## Generate a hook script

**When to use:** You need repeatable, editable Frida logic (custom argument rewriting, file/URL logging, multi-method hooks) instead of one-shot REPL commands.

1. Generate a template for the class:

```
ios hooking generate simple iGoat_Swift.RCreditInfo
```

2. Edit the emitted script, then load it into the live session with `source` (Frida REPL command) or save it and run it directly:

```
objection -d -n "iGoat-Swift" -s hook.js explore
```

3. Template shape produced by the generator:

```
var target = ObjC.classes.iGoat_Swift.RCreditInfo;

Interceptor.attach(target['+ sharedSchema'].implementation, {
onEnter: function (args) {
console.log('Entering + sharedSchema!');
},
onLeave: function (retval) {
console.log('Leaving + sharedSchema');
},
});

Interceptor.attach(target['+ className'].implementation, {
onEnter: function (args) {
console.log('Entering + className!');
},
onLeave: function (retval) {
console.log('Leaving + className');
},
});

Interceptor.attach(target['- cvv'].implementation, {
onEnter: function (args) {
console.log('Entering - cvv!');
},
onLeave: function (retval) {
console.log('Leaving - cvv');
},
});

Interceptor.attach(target['- setCvv:'].implementation, {
onEnter: function (args) {
console.log('Entering - setCvv:!');
},
onLeave: function (retval) {
console.log('Leaving - setCvv:');
},
});
```

## Command quick reference

| Command | Purpose |
|---|---|
| `env` | Print bundle, caches, documents, library paths |
| `ios bundles list_bundles` | Enumerate app/system bundles with versions |
| `ios bundles list_frameworks` | Enumerate linked frameworks and SDK versions |
| `memory list modules` | List resident modules with base addresses |
| `memory list exports <module>` | List exported symbols of a module |
| `ios hooking list classes` | Dump all Objective-C classes |
| `ios hooking search classes <str>` | Filter classes by substring |
| `ios hooking list class_methods <class>` | List selectors of one class |
| `ios hooking search methods <str>` | Filter selectors by substring |
| `ios hooking watch class <class>` | Hook every method of a class |
| `ios hooking watch method "-[Class sel:]" --dump-args --dump-return --dump-backtrace` | Hook one selector with full dumps |
| `ios hooking set return_value "-[Class sel:]" <bool>` | Force a boolean return value |
| `ios hooking generate simple <class>` | Emit an editable Frida hook template |
| `frida-ps -Uia` | List apps/processes on the device |
