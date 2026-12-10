# Android SELinux Field Playbook: Domains, AVC Denials, and Policy Manipulation

**Scope and preconditions.** Every technique below requires an already-compromised or lab-controlled device. You need one of:

- A rooted device with a Magisk-style root framework providing `magiskpolicy` (rooted + policy-modifiable).
- A `userdebug`/`eng` build with `adb root` and writable SELinux policy paths.
- An explicitly modifiable lab image (AVB/dm-verity disabled) where `/system/etc/selinux/` can be replaced at boot.

None of these are initial access. AVB/dm-verity and read-only system partitions normally block writing `plat_seapp_contexts` directly; a `remount` is not a bypass. Use a lab image or a root framework's supported boot-time policy mechanism.

---

## Deriving an APK's process domain and data type

**When to use:** You need to know the SELinux domain an app runs in and the type/MLS categories applied to its data directory, before you reason about denials or attempt to move a package into another domain.

**Action 1 — Read the two policy inputs.** `mac_permissions.xml` maps signing identity (optionally refined by package name) to `seinfo`. `seapp_contexts` matches `seinfo` plus selectors (UID class, package name, privileged/ephemeral status, target SDK, isolated/SDK-sandbox state) and emits domain, type, and `levelFrom`.

```
adb shell cat /system/etc/selinux/plat_mac_permissions.xml
adb shell cat /system/etc/selinux/plat_seapp_contexts
```

**Action 2 — Confirm the runtime mapping.**

```
adb shell ps -AZ | grep com.example.target
adb shell run-as com.example.target cat /proc/self/attr/current
adb shell ls -Zd /data/user/0/com.example.target # root usually required
```

**Action 3 — Know who applies the labels.** At install, PackageManager delegates data-directory labeling to `installd`, which applies the selected object type. At launch, Zygote forks and calls `selinux_android_setcontext()` before app code runs, so the child enters its domain while the parent stays `zygote`.

**Action 4 — Do not assume first-match-by-line-order.** Entries are sorted by a defined specificity precedence and checked until the first match.

| Precedence factor | Effect |
| --- | --- |
| Fixed vs. prefix user/name selector | Fixed or longer selector wins |
| `seinfo` specified vs. unspecified | Specified `seinfo` wins |
| Platform vs. vendor entry | Platform wins (final precedence step) |

---

## Moving a package into another existing domain

**When to use:** You have a research APK you control and want it to inherit an existing privileged domain's MAC restrictions removed, on a policy-modifiable image. The target domain must already exist and have suitable rules. This changes SELinux domain and data type only — the Linux UID is unchanged.

**Action 1 — Add a package-specific mapping to `plat_seapp_contexts`** (requires a modifiable system partition or boot-time policy mechanism):

```
user=_app seinfo=default name=com.example.research \
domain=system_app type=system_app_data_file levelFrom=user
```

**Action 2 — Verify the new labels at runtime.**

```
adb shell ps -AZ | grep com.example.research
adb shell ls -Zd /data/user/0/com.example.research
```

---

## Reading an AVC denial as a policy tuple

**When to use:** An operation fails and you need the exact source/target/class/permission tuple to write a minimal rule.

An AVC record states the rejected tuple directly: permissions in `{ ... }`, source domain in `scontext`, target type/domain in `tcontext`, object class in `tclass`. `permissive=0` means enforcement blocked it.

```
avc: denied { open read write } for pid=8821 comm="exploit_poc" name="mem"
scontext=u:r:shell:s0
tcontext=u:object_r:proc_mem:s0
tclass=file permissive=0
```

Translation for the above: the `shell` domain lacks `proc_mem:file { open read write }`.

---

## Collecting AVC denials

**When to use:** You need a clean denial window while reproducing the operation. Kernel-log availability differs between production and debug builds.

**Action 1 — Start a live capture, then reproduce the operation.**

```
adb shell su -c 'dmesg -w | grep "avc:"'
adb logcat -b all | grep 'avc:'
adb shell su -c 'cat /proc/kmsg' | grep 'avc:'
```

**Action 2 — If the access fails with no visible AVC**, check for `dontaudit` suppression. Query the live binary policy with a SETools `sesearch` build that supports Android policy:

```
adb push sesearch /data/local/tmp/ && adb shell chmod 755 /data/local/tmp/sesearch
adb shell /data/local/tmp/sesearch --dontaudit /sys/fs/selinux/policy \
| grep -E '(^dontaudit shell |^dontaudit untrusted_app )'
```

**Action 3 — Temporarily flip the failing domain to permissive on an isolated lab device** to surface the remaining denial chain, then restore enforcement:

```
adb shell su -c "magiskpolicy --live 'permissive shell'"
# Reproduce, collect AVCs
adb shell su -c "magiskpolicy --live 'enforce shell'"
```

---

## Turning captured denials into rules

**When to use:** You have AVCs and need candidate rules.

**Action 1 — Generate candidates.** `audit2allow` output is a starting point only; blindly applying it can grant sensitive kernel-memory or device access. Reduce every candidate to the exact source, target, class, and permissions the PoC requires.

```
adb pull /sys/fs/selinux/policy ./policy
adb logcat -b events -d | audit2allow -p ./policy
```

---

## Relabeling files with chcon

**When to use:** The PoC has the correct UID and process domain but its executable or library carries the wrong target type. Files copied to `/data/local/tmp` normally get a path-defined label such as `shell_data_file`.

**Action 1 — Record the original label before changing anything.**

```
adb shell su -c 'ls -Z /data/local/tmp/exploit_poc'
```

**Action 2 — Apply the type the caller is permitted to use** (`execute`, `entrypoint`, `map`, or `read`):

```
adb shell su -c 'chcon u:object_r:shell_exec:s0 /data/local/tmp/exploit_poc'
adb shell su -c 'ls -Z /data/local/tmp/exploit_poc'
```

**Action 3 — Restore the original label after testing.** This does not persist against `restorecon`, filesystem relabeling, or boot-time relabel logic.

```
adb shell su -c 'restorecon -v /data/local/tmp/exploit_poc'
```

**Action 4 — Find the expected type in the merged, regex-based `file_contexts` sources.**

```
adb shell su -c 'cat /system/etc/selinux/plat_file_contexts' | grep '/data/local/tmp'
adb shell su -c 'cat /vendor/etc/selinux/vendor_file_contexts' | grep '/vendor/bin'
```

---

## Mapping pseudo-filesystems with genfscon

**When to use:** The target is a `procfs`, `sysfs`, or `debugfs` object. These use `genfscon` path mappings instead of persistent per-inode labels.

**Action 1 — Add the mapping.** This only assigns a target type; the test domain still needs the corresponding allow rule and object class.

```
magiskpolicy --live 'genfscon proc /kallsyms u:object_r:proc_kallsyms:s0'
magiskpolicy --live 'allow myexploit_t proc_kallsyms file { open read getattr }'
```

---

## Testing another domain with runcon

**When to use:** You need to answer one narrow question, such as whether `cameraserver` can open a GPU node, or whether an app domain can read a specific procfs object. Follow every new AVC instead of broadening the domain globally.

**Preconditions — all three must hold before `runcon` succeeds:**

1. Caller-to-target process `{ transition setexec }`.
2. Target-domain entrypoint access to the executable type.
3. Permission for the target to use inherited ADB descriptors, sockets, and terminal devices.

The Linux UID is inherited separately, so `runcon ... id` can report UID 0 inside a restricted SELinux domain.

```
magiskpolicy --live 'allow magisk system_app process { transition dyntransition setexec }'
magiskpolicy --live 'allow system_app toolbox_exec file { entrypoint execute read open getattr map }'
magiskpolicy --live 'allow system_app adbd fd use'
magiskpolicy --live 'allow system_app adbd unix_stream_socket { read write }'
magiskpolicy --live 'allow system_app devpts chr_file { read write open getattr ioctl }'
adb shell su -c 'runcon u:r:system_app:s0 id'
```

---

## Live policy edits with magiskpolicy

**When to use:** Root is available and `magiskpolicy` can parse binary/runtime policy; `--live` immediately loads the result into the kernel.

**Supported operations:** `allow`, `deny` (removes matching allow bits), audit controls, per-type permissive/enforcing state, new types and attributes, transitions, `genfscon`, and ioctl extended permissions.

```
magiskpolicy --live 'allow shell proc_mem file { open read write getattr }'
magiskpolicy --live 'deny untrusted_app shell_data_file file execute'
magiskpolicy --live 'auditallow untrusted_app app_data_file file { read write }'
magiskpolicy --live 'permissive untrusted_app'
magiskpolicy --live 'enforce untrusted_app'
```

---

## Dedicated exploit-testing domain

**When to use:** Prefer this over making `shell`, `untrusted_app`, or the whole device permissive. The executable label becomes the transition trigger: when `shell` executes a file labeled `myexploit_exec_t`, `type_transition` selects `myexploit_t`.

**Action 1 — Define the type, attribute, and transition.**

```
magiskpolicy --live 'create myexploit_t'
magiskpolicy --live 'allow myexploit_t myexploit_exec_t file { entrypoint execute read open getattr map }'
magiskpolicy --live 'type_transition shell myexploit_exec_t process myexploit_t'
```

**Action 2 — Add only the resources the PoC needs,** then run the PoC and inspect the domain's AVCs to discover what it still lacks.

**Action 3 — Keep the blast radius small.** Never widen `myexploit_t` rules by copying a whole platform domain's allow set.
