# Android SELinux Policy Analysis

## Preconditions

| Requirement | Detail |
|---|---|
| Device | Authorized Android 8+ research device (Treble layout, `system`, `system_ext`, `product`, `vendor`, `odm`) |
| Access | `root` on device (`Magisk`/`KernelSU`/`APatch` grant it; `su -c` used below) |
| Host tools | `adb` on host; `setools-android` builds of `seinfo`/`sesearch` pushed to `/data/local/tmp/` |
| Data collection | Capture both live `/sys/fs/selinux/policy` and partition CIL/`*.te` inputs for stock-vs-live diffing |
| Caveat | A rooted test phone may carry extra domains/rules from the rooting framework or policy-injection modules |

## Treble policy layout

| Path | Contents |
|---|---|
| `/system/etc/selinux/` | platform policy, contexts, mappings, `bug_map` |
| `/system_ext/etc/selinux/` | `system_ext` policy and contexts |
| `/product/etc/selinux/` | product policy and contexts |
| `/vendor/etc/selinux/` | OEM policy, contexts, precompiled policy |
| `/odm/etc/selinux/` | device-specific policy and contexts |
| `/sys/fs/selinux/policy` | live merged binary policy (authoritative target) |

Platform **public** types are the API vendor policy may reference; **private** types are implementation details. Compatibility CIL maps old versioned public attributes to current concrete types so a newer platform runs with an older vendor partition. Vendor-defined types should use the `vendor_` namespace.

## Extract the effective policy

**When to use:** Before any allow-rule analysis — reviews of AOSP `.te` files or a single partition's CIL miss OEM rules, compatibility mappings, and runtime injection.

```bash
adb shell getenforce
adb shell id -Z
adb shell su -c 'cat /sys/fs/selinux/policy' > live-policy
adb pull /system/etc/selinux/ system-selinux/
adb pull /system_ext/etc/selinux/ system-ext-selinux/
adb pull /product/etc/selinux/ product-selinux/
adb pull /vendor/etc/selinux/ vendor-selinux/
adb pull /odm/etc/selinux/ odm-selinux/
```

If `adb pull` skips a context or XML file, stream it through the privileged shell:

```bash
adb exec-out su -c 'cat /system/etc/selinux/plat_seapp_contexts' > plat_seapp_contexts
```

Establish a baseline and identify permissive domains before interpreting individual rules:

```bash
adb shell su -c '/data/local/tmp/seinfo --stats /sys/fs/selinux/policy'
adb shell su -c '/data/local/tmp/seinfo --permissive /sys/fs/selinux/policy'
```

An unexpected permissive domain on a production image means denials for that domain are audited but not enforced. On a rooted phone, however, a permissive domain or unusually high rule count likely belongs to the rooting framework, not stock firmware. Older SETools ports may misreport modern policy features — confirm surprising counts with `sesearch` or a second parser rather than assuming absence.

## Neverallow is a build assertion, not a runtime rule

**When to use:** When deciding whether a rule that appears in the live policy was allowed by the source policy.

1. Treat `seinfo --stats` showing `Neverallow: 0` as expected — `neverallow` constrains compilation and compatibility testing and is not preserved in the loaded binary policy.
2. Do not use the source `neverallow` set to judge the runtime image.
3. Use a stock-to-live policy diff as the runtime integrity check; a live-policy injector can add allows the original source would have rejected.

## Query from the compromised domain

**When to use:** Enumerating what a target app domain can reach once code execution in that domain is established.

1. Obtain the exact domain first:

```bash
adb shell id -Z
adb shell su -c 'cat /proc/<pid>/attr/current'
```

Android has multiple app domains (`untrusted_app_*` variants per target SDK, isolated-app, SDK-sandbox). Querying `untrusted_app` blindly can omit the real path — replace it with the confirmed domain.

2. Enumerate permissions by class:

```bash
P=/sys/fs/selinux/policy
S=/data/local/tmp/sesearch
adb shell su -c "$S -A -s untrusted_app $P"
adb shell su -c "$S -A -s untrusted_app -c file $P"
adb shell su -c "$S -A -s untrusted_app -c chr_file $P"
adb shell su -c "$S -A -s untrusted_app -c process $P"
adb shell su -c "$S -A -s untrusted_app -c process -p transition $P"
```

3. Enumerate cross-domain IPC separately — it often supplies the first edge from an app to a privileged parser or service:

```bash
adb shell su -c "$S -A -s untrusted_app -c binder $P"
adb shell su -c "$S -A -s untrusted_app -c unix_stream_socket -p connectto $P"
adb shell su -c "$S -A -s untrusted_app $P" | grep vendor_
```

4. Search globally for permissions that make a compromised target domain valuable:

```bash
for cap in sys_admin sys_rawio sys_ptrace sys_module; do
  adb shell su -c "$S -A -c capability -p $cap $P"
done
adb shell su -c "$S -A -c file -p execute $P" | grep -E 'data_file|tmpfs'
adb shell su -c "$S -A -t proc_mem $P" | grep vendor_
adb shell su -c "$S -A -t kmsg_device $P" | grep vendor_
```

| High-value pattern | Why it matters |
|---|---|
| Broad `chr_file` access with `ioctl` | Primitive against a kernel driver |
| Privileged Binder / Unix-socket targets | First hop to a privileged service or HAL |
| Executable writable storage | Code execution outside the sandbox |
| Sensitive persistent files | Credential / config theft |
| Powerful Linux capabilities (`sys_admin`, `sys_rawio`, `sys_ptrace`, `sys_module`) | Kernel compromise potential |

An allow rule is not code execution by itself. Its offensive significance is that execution in the source domain inherits that authority and may reach a second vulnerable driver, HAL, or service. Treat results as leads: correlate every rule with an object label and a reachable code path.

## Convert rules into an attack-path graph

**When to use:** When the raw allow list is too large to prioritize, or when you need multi-stage chains.

1. Fix the starting domain and confirm its real context on the target process.
2. Enumerate reachable files, device nodes, Binder services, Unix sockets, and allowed transitions.
3. Resolve each result to the concrete object — attributes returned by `sesearch` can map to many concrete types:

```bash
adb shell ls -Z <path>
adb shell service list
adb shell su -c 'cat /system/etc/selinux/plat_seapp_contexts'
adb shell su -c 'cat /vendor/etc/selinux/file_contexts'
```

For device nodes, resolve major/minor to the owning driver.

4. Check whether attacker-controlled data reaches code in the target service or driver.
5. Re-run the policy query with each reachable service/HAL domain as the new source.
6. Prioritize chains ending in:

| End state | Rationale |
|---|---|
| Driver `ioctl` path | Kernel primitive |
| Process-memory access | Process compromise |
| Module loading | Kernel code load |
| Raw hardware access | Device control |
| Sensitive writes | Integrity / credential impact |
| Domain transition | Privilege escalation by design |

Give vendor policy special attention: OEM HALs and proprietary daemons frequently connect application-reachable IPC to device-specific kernel drivers. The finding is the conjunction *reachable entry point* + *exploitable implementation* + *policy permission to reach the next target* — not an overbroad rule in isolation.

## Android 16 portability checks

**When to use:** On Android 16 devices, before assuming the type of a `/proc` or `/sys` path.

**Precondition:** Android 16 with vendor API level `202504` or later — `genfscon` labels are selectable via `BOARD_GENFS_LABELS_VERSION`, stored in `/vendor/etc/selinux/genfs_labels_version.txt`. The same path can receive a different type when paired with another vendor partition.

```bash
adb shell cat /vendor/etc/selinux/genfs_labels_version.txt
adb shell ls '/system/etc/selinux/plat_sepolicy_genfs_*'
adb shell cat /vendor/etc/selinux/plat_sepolicy_vers.txt
adb shell cat /sys/fs/selinux/policyvers
```

`/sys/fs/selinux/policyvers` reports the maximum binary-policy version the kernel supports — it is not the Treble platform-policy identifier and does not necessarily equal the loaded binary's version. Resolve versioned types through `/system/etc/selinux/mapping/*.cil` rather than stripping suffixes by assumption.

## Android 16 selector domains

**When to use:** When hunting review targets on Android 16.

Android 16 adds policy selectors for `sdk_sandbox_next`, `sdk_sandbox_audit`, and the privileged virtualization terminal domain `vmlauncher_app`. Query them as distinct domains.

| Domain | Role |
|---|---|
| `sdk_sandbox_next` | Successor sandbox domain |
| `sdk_sandbox_audit` | Uses `auditallow` telemetry to measure currently permitted accesses |
| `vmlauncher_app` | Virtualization-service and VM-management reachability |

```bash
grep -E 'sdk_sandbox_(next|audit)|vmlauncher_app' plat_seapp_contexts
P=/sys/fs/selinux/policy
S=/data/local/tmp/sesearch
adb shell su -c "$S -A -s sdk_sandbox_audit $P"
adb shell su -c "$S -A -s vmlauncher_app $P"
```

These rules identify review targets and release-portability risks; they do not prove exploitation.

## Denial metadata for prioritization

**When to use:** To rank components with recurring policy friction.

```bash
adb shell cat /system/etc/selinux/bug_map
adb shell cat /vendor/etc/selinux/selinux_denial_metadata
```

`bug_map` and `selinux_denial_metadata` map denial tuples to issue identifiers. Use them to prioritize — not as evidence that the denied operation is allowed or that the target is exploitable.

## Confirm kernel-side primitives

**When to use:** After policy analysis shows the permissions needed post-primitive — kernel bypass mechanics live in the canonical kernel page, not here.

```bash
adb shell zcat /proc/config.gz | grep -E 'SELINUX_DEVELOP|CFI_CLANG|PTR_AUTH|MTE|KASAN_HW_TAGS|SHADOW_CALL_STACK'
adb shell cat /sys/fs/selinux/avc/hash_stats
adb shell grep -E ' selinux_state$| selinux_enforcing' /proc/kallsyms
```
