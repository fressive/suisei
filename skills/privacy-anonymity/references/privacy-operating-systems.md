# Privacy Operating Systems — Field Playbook

## Scope and hard limits

Privacy-focused operating systems reduce routing and persistence mistakes. None of them compensate for:

- Identifying behavior (writing style, schedule, language artifacts, account overlap).
- Compromised hardware (malicious firmware, BIOS implants, hardware keyloggers).
- A powerful observer able to correlate both ends of a connection.

A live OS booted on hostile hardware does not neutralize that hardware. Treat every compartment as disposable and rebuildable.

## Isolation model selection

| System | Best fit | Persistence | Network enforcement | Main tradeoff | Preconditions |
|---|---|---|---|---|---|
| Tor Browser on maintained OS | Occasional anonymous web browsing | Session-scoped by default | Browser traffic only | Other apps and host remain outside Tor | Updated host OS, Tor Browser from official site |
| Tails | Portable, amnesic, single-purpose sessions | Optional encrypted Persistent Storage | All Internet traffic forced through Tor | Reboot friction; firmware/hardware trust | Supported USB, verified image, bootable on trusted hardware |
| Whonix | Persistent apps needing forced Tor routing | Persistent VMs | Gateway/workstation split | Host/hypervisor and identity mixing remain | Supported hypervisor, patched host + templates |
| Qubes-Whonix | Strong compartment separation for advanced users | Per-qube | Dedicated network qubes and Whonix | Hardware requirements and operational complexity | Qubes-capable hardware, VT-x/AMD-V, Xen-supported CPU |

Rule: choose the least complex option that still prevents the specific mistake you are guarding against. Tails for "must not persist". Whonix for "must not leak IP from a persistent app". Qubes for "must not cross-contaminate identities".

## Tails

Tails boots from removable media, routes Internet traffic through Tor, and is designed to leave minimal local state. It cannot protect against compromised BIOS/firmware/hardware, identifying disclosures, file metadata, or an observer correlating both ends.

### Tails: single-purpose workflow

**When to use:** You need a one-off activity with no residual local state, on hardware you physically control, and no link between sessions.

1. Download Tails from the official site using a trusted, updated computer.
2. Follow the official verification/install process — verify image signature and checksum before writing to media.
3. Use a dedicated, supported USB drive for booting only. Do not use the same device as a general file-transfer drive; its filesystem and wear-leveling can leak artifacts.
4. Boot on hardware you physically control. Precondition: known-good firmware, no untrusted peripherals, no keylogging devices.
5. Leave Persistent Storage disabled unless the workflow genuinely requires it.
6. If Persistent Storage is enabled: persist only the required categories, set a strong passphrase, and remember that the passphrase itself is the single point of failure.
7. Connect to a lawful network. If a captive portal is unavoidable:
   - Use the Tails **Unsafe Browser** for the portal only.
   - Disclose no unnecessary identity.
   - Close Unsafe Browser immediately after authentication.
   - Connect to Tor before any sensitive activity.
8. Configure a Tor bridge when direct Tor visibility or blocking matters.
9. Perform exactly one contextual identity/purpose per session. Restart between activities that must not be linked.
10. Inspect and sanitize files before publishing. Do not open downloaded active documents in an application that could bypass the intended context.
11. Shut down fully when finished and keep the USB physically secure.

## Whonix

Whonix separates a Tor-routing Gateway from a Workstation whose applications cannot directly learn the external IP. This removes proxy/DNS misconfiguration as a failure mode. It does not protect against host, hypervisor, behavior, or document-level identity leaks. Do not use one Workstation for multiple identities, and do not mix anonymous and non-anonymous activity.

### Whonix: compartment workflow

**When to use:** Applications must persist state, yet every TCP connection must be forced through Tor without operator-managed proxy settings.

1. Verify the Whonix image and virtualization platform from official sources.
2. Patch host, hypervisor, Gateway, and Workstation before use. Whonix templates are outdated by default on new installs; unpatched Gateway/Workstation negate the isolation guarantee.
3. Clone a fresh Workstation per identity or engagement. Never clone a VM after identity-bearing state has been introduced — the clone inherits that state.
4. Keep out of the Workstation: personal accounts, host shared folders, clipboard synchronization, USB device passthrough, time/location data that reveals routine.
5. Use snapshots for recovery only. Snapshots are not a backup strategy and are not identity separation.
6. Verify the Workstation has no Internet path when the Gateway is stopped.
   - Power off Gateway.
   - From Workstation: attempt DNS resolution and TCP connect to an external address.
   - Expected: total failure. Any success means a leak path.
7. For especially risky files, open them in a disposable VM/qube and export only a sanitized result.

## Qubes OS and Qubes-Whonix

Qubes implements security by compartmentalization on Xen. A compromise in one domain does not automatically reach others, but applications inside the same qube are not isolated from each other. Disposable qubes provide fresh state for untrusted sites, files, and devices.

### Qubes: qube layout

**When to use:** Multiple trust levels, identities, or engagements must coexist on one machine without cross-contamination.

```
vault-offline          keys, recovery codes; no network
personal              real-identity daily accounts
client-red-2026       engagement administration only
client-red-net        approved VPN/bastion routing
anon-research         Qubes-Whonix Workstation
anon-research-net     Whonix Gateway
disp-untrusted        links and document rendering
```

### Qubes: operating rules

1. Give each qube exactly one trust level and one identity purpose.
2. Keep secrets in the offline vault qube; move them with explicit inter-qube copy/file operations.
3. Open unsolicited files and links in disposables.
4. Route only intended qubes through Whonix or a dedicated VPN qube.
5. Label windows distinctly; stop unrelated qubes during sensitive work to reduce screen/clipboard/side-channel exposure.
6. Do not assume two qubes prevent correlation when they share accounts, content, schedules, or payments.

## Verification and maintenance

| Check | Command / method | Pass condition |
|---|---|---|
| Installer integrity | Verify image signature/checksum per official instructions | Signature matches published value |
| Template patching | Update templates first, then restart dependent qubes/VMs | All templates current; dependents restarted after update |
| Network deny | Stop Gateway/Tor proxy, then attempt DNS + TCP from client | No resolution, no connection |
| DNS | Resolve from inside the client compartment | Response path matches the intended resolver only |
| IPv6 | Attempt IPv6 egress from client | Blocked unless explicitly required |
| Clock | Compare compartment clock to host/NTP | Skew within tolerance; no identity-bearing timezone mismatch |
| Clipboard | Copy/paste across compartments | Disabled where separation is required |
| Shared directories | List mounts in client compartment | No host/shared folder mounted |
| USB assignment | Attach device, check which qube claims it | Only the intended qube |
| Residual state | Inspect Tails Persistent Storage categories and VM snapshots | No identity-bearing leftovers |
| Backup integrity | Restore encrypted offline backup in an isolated environment | Restoration succeeds; keys usable |

Maintenance order matters:

1. Patch templates.
2. Restart dependent qubes/VMs.
3. Re-run the network-deny and DNS checks.
4. Rebuild a compartment after suspected compromise. Changing its egress IP is insufficient — the compromise persists in the compartment.

### Key handling

- Keep encrypted offline backups of seeds and keys.
- Test restoration in an isolated environment on a schedule, not during an engagement.

## Quick decision table

| Requirement | Pick | Reject if |
|---|---|---|
| No residue, one-off session | Tails | Need persistent application state |
| Persistent app + forced Tor routing | Whonix | Host cannot be patched |
| Multiple identities on one machine | Qubes-Whonix | Hardware unsupported, operator cannot maintain templates |
| Untrusted document/link handling | Qubes disposable | Only a non-compartmented OS is available |
| Captive portal present | Tails Unsafe Browser for portal, then Tor | Portal requires disclosing identity |
