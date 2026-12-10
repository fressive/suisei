# rpcclient Enumeration Field Playbook

## Session Setup, Authentication, and Batching

**When to use:** Any time you have SMB/RPC reachability to a Windows or Samba target and need SAMR/LSARPC enumeration data.

**Preconditions:** `rpcclient` from the Samba client package (4.x+ for Kerberos ccache and `--pw-nt-hash`); SMB 445/135 TCP reachable; valid credentials or an anonymous/null session allowed by the server's `map to guest` / null-session policy. Kerberos requires the service **FQDN** so the SPN matches — an IP alone will not build a ticket.

1. Establish one session and batch all commands with `-c 'cmd1;cmd2'` so you reuse a single authenticated handle instead of reconnecting per call.

```bash
# Null session (anonymous, only if server policy permits)
rpcclient -N -U '' -c 'srvinfo;enumdomains;lsaquery'

# NTLM, prompted for password (omit %password)
rpcclient -U 'DOMAIN/user' -c 'enumdomusers;enumdomgroups'

# Pass-the-hash (NT hash)
rpcclient --pw-nt-hash -U 'DOMAIN/user%aad3b435b51404eeaad3b435b51404ee'

# Kerberos ccache: keep FQDN for the SPN, pin IP with -I
rpcclient --use-krb5-ccache="$KRB5CCNAME" -I dc.example.com -c 'enumdomusers;enumdomgroups'

# Force SMB signing or encryption
rpcclient --client-protection=sign  -U 'DOMAIN/user' -c 'srvinfo'
rpcclient --client-protection=encrypt -U 'DOMAIN/user' -c 'enumdomusers'
```

2. Never place cleartext passwords on a shared command line. Prompt instead, or use an auth file with `0600` perms containing `username`, `password`, and `domain` keys:

```bash
rpcclient -A /tmp/auth.txt -c 'enumdomusers'
chmod 600 /tmp/auth.txt
```

3. Confirm what the session actually is before trusting results: `getusername` for the bound identity, `srvinfo` for the server, `netremotetod` for time skew.

**Detection note:** repeated SAMR/LSARPC queries, especially large RID ranges, map to Defender for Identity "Anomalous SAMR activity" (ATT&CK T1087/T1069). Assume enumeration is logged.

---

## RID/SID Fundamentals

**When to use:** Interpreting every RID-based result below, and building candidate SIDs for batched lookups.

**Preconditions:** none (reference knowledge).

- A SID of the form `S-1-5-21-<domainAuth>-<domainId>-<domainRid>-<RID>` identifies a domain principal; the trailing number is the RID allocated inside that domain.
- Same account can appear as hex (`0x457`) and decimal (`1111`); `1111` = `0x457`.
- On a domain member, the machine account's own domain SID differs from the AD domain SID. Validate the prefix before cycling RIDs: resolve one known local account and one known domain account, then use the domain SID for domain RID ranges.

---

## Server, Domain, and Trust Enumeration

**When to use:** First-pass reconnaissance on a domain member or DC; establishing domain SIDs needed for later SID work.

**Preconditions:** session established; anonymous access may be limited.

1. Map the target.

| Command | Purpose |
|---|---|
| `srvinfo` | Server name, OS, version, domain role |
| `enumdomains` | List domains visible to the server |
| `lsaquery` | Fetch the domain SID / LSA policy info |
| `querydominfo <DOMAIN>` | Domain password policy, lockout, machine role |
| `enumtrust` | Trust relationships (SAMR/SRVSVC) |
| `dsenumdomtrusts` | Trusted domains in an AD forest (LSARPC-DS) |
| `dsroledominfo` | Primary domain info (LSARPC-DS) |

```bash
rpcclient -N -U '' -c 'srvinfo;enumdomains;lsaquery;querydominfo DOMAIN'
rpcclient -U 'DOMAIN/user' -c 'enumtrust;dsenumdomtrusts'
```

---

## User Enumeration

**When to use:** Building the account list, harvesting descriptions, and locating privileged accounts.

**Preconditions:** SAMR access; `enumdomusers` may be denied while `lookupnames` is allowed — treat them as separate access checks.

1. List users and pull detail.

| Command | Purpose |
|---|---|
| `enumdomusers` | Enumerate domain users |
| `querydispinfo` | Account name, full name, **description**, RID |
| `queryuser <0xRID>` | Full user record, timestamps, account-control flags |
| `queryusergroups <0xRID>` | Groups a user belongs to |
| `lookupnames <name> [...]` | Names → SID/RID |
| `queryuseraliases builtin\|domain <sid2> [...]` | Alias membership for users |

```bash
rpcclient -U 'DOMAIN/user' -c 'enumdomusers;querydispinfo;queryuser 0x1f4;queryusergroups 0x1f4'
```

2. Read `querydispinfo` descriptions for operational notes, service account hints, or accidentally stored secrets — the field most operators skip.

---

## Group and Alias Enumeration

**When to use:** Mapping privilege structure and identifying groups that map to admin-equivalent rights.

**Preconditions:** SAMR access.

1. Enumerate and expand membership.

| Command | Purpose |
|---|---|
| `enumdomgroups` | List domain groups |
| `querygroup <0xRID>` | Group details (name, attributes, member count) |
| `querygroupmem <0xRID>` | Members of a group |
| `samlookuprids domain <rid> [...]` | Resolve several member RIDs in one request |
| `enumalsgroups` | List alias groups |
| `queryaliasmem builtin\|domain` | Alias members |
| `queryaliasinfo builtin\|domain` | Alias details |

```bash
rpcclient -U 'DOMAIN/user' -c 'enumdomgroups;querygroup 0x200;querygroupmem 0x200;samlookuprids domain 0x1f4 0x44f'
```

2. Pipe `querygroupmem` output straight into `samlookuprids` to turn RIDs into names without one call per member.

---

## Password Policy and Account Password Data

**When to use:** Before any guessing or spraying attempt, and to decide whether an NT hash is even plausible.

**Preconditions:** valid credentials preferred; access differs between Windows and Samba targets. **Read the full effective lockout policy via SMB/LDAP enumeration first** — SAMR alone may not show it.

1. Query policy and per-account info.

```bash
rpcclient -U 'DOMAIN/user' -c 'getdompwinfo DOMAIN;getusrdompwinfo 0x1f4'
```

| Command | Returns |
|---|---|
| `getdompwinfo <DOMAIN>` | Minimum password length, password-property flags exposed by SAMR |
| `getusrdompwinfo <0xRID>` | Password info tied to one user handle |

2. Treat SAMR guessing as lockout-capable; prefer spraying across accounts with one password each, and only after lockout thresholds are known.

---

## Batched SID Translation and RID Cycling

**When to use:** `enumdomusers` is denied but `lookupnames` works; you need to test many candidate RIDs fast.

**Preconditions:** LSARPC access independent of SAMR; a known base domain SID (from `lsaquery` or a resolved account).

1. Resolve one known principal to learn the base SID, then batch-translate candidate SIDs:

```bash
rpcclient -N -U '' -c 'lookupsids S-1-5-21-...-500 S-1-5-21-...-501 S-1-5-21-...-1000'
```

2. Automate the same approach with `enum4linux-ng` (RID cycling is opt-in; `-R` sets batch size, `-r` sets explicit ranges):

```bash
enum4linux-ng -R 100 -r 500-550,1000-2000
```

3. Prefer `lookupsids` batching over per-RID `queryuser` loops — one session instead of one connection per RID.

**Slow fallback (one SAMR query per RID)** — use only when batching is unavailable:

```bash
for i in $(seq 500 1100); do
  rpcclient -N -U "" [IP_ADDRESS] -c "queryuser 0x$(printf '%x\n' $i)" | grep "User Name\|user_rid\|group_rid" && echo "";
done
```

4. `samrdump.py` covers the same ground when scripting the RID sweep.

---

## Shares, Sessions, and Active Use

**When to use:** Recon phase — knowing what is shared and who is connected, before moving to shares or lateral paths.

**Preconditions:** share listing is usually low privilege; session/file/connection enumeration usually needs more.

| Command | Purpose |
|---|---|
| `netshareenumall` | All shares |
| `netsharegetinfo <share>` | Share details |
| `netsessenum` | Open SMB sessions (often privileged) |
| `netfileenum` | Remotely open files (often privileged) |
| `netconnenum` | Network connections |

```bash
rpcclient -U 'DOMAIN/user' -c 'netshareenumall;netsharegetinfo ADMIN$;netsessenum;netfileenum;netconnenum'
```

---

## Privileges and Account Rights

**When to use:** Identifying service-logon assignments and unusual local grants that enable privilege escalation, without changing anything.

**Preconditions:** sufficient policy access; read-only intent.

```bash
rpcclient -U 'DOMAIN/user' -c 'enumprivs;lsaenumacctrights S-1-5-21-...-500;lsaenumprivsaccount S-1-5-21-...-500'
```

| Command | Purpose |
|---|---|
| `enumprivs` | Known privilege names |
| `lsaenumacctrights <SID>` | Rights assigned to a principal |
| `lsaenumprivsaccount <SID>` | Privileges held by a principal |

---

## Mutating Commands (Authorized Use Only)

**When to use:** Only under an explicit written change request (account provisioning, cleanup, rights assignment). Never as part of enumeration.

**Preconditions:** write permission on the target; approved scope; recorded change ticket.

| Command | Effect |
|---|---|
| `createdomuser <pass> <name>` | Creates a domain user |
| `deletedomuser <0xRID>` | Deletes a domain user |
| `lsaaddacctrights <SID> <right>` | Adds account rights |
| `lsaremoveacctrights <SID> <right>` | Removes account rights |

```bash
# Example — authorized only
rpcclient -U 'DOMAIN/admin' -c 'createdomuser P@ssw0rd svc-backup;lsaaddacctrights S-1-5-21-...-1104 SeServiceLogonRight'
```

---

## Command-to-Interface Reference

**When to use:** Debugging a denied call — knowing which pipe an operation rides on helps when a specific RPC interface is filtered but others are not.

| Command | Interface | Description |
|---|---|---|
| `queryuser` | SAMR | Retrieve user information |
| `querygroup` | SAMR | Retrieve group information |
| `querydominfo` | SAMR | Retrieve domain information |
| `enumdomusers` | SAMR | Enumerate domain users |
| `enumdomgroups` | SAMR | Enumerate domain groups |
| `samlookuprids domain` | SAMR | Resolve several domain RIDs in one request |
| `getdompwinfo` | SAMR | Exposed domain password information |
| `getusrdompwinfo` | SAMR | Password information for a user handle |
| `createdomuser` | SAMR | Create a domain user (permission required) |
| `deletedomuser` | SAMR | Delete a domain user (permission required) |
| `lookupnames` | LSARPC | Resolve names to SIDs |
| `lookupsids` | LSARPC | Resolve SIDs to names; batched RID cycling |
| `lsaenumacctrights` | LSARPC | Rights assigned to a SID |
| `lsaaddacctrights` | LSARPC | Add account rights (permission required) |
| `lsaremoveacctrights` | LSARPC | Remove rights from an account (permission required) |
| `netsessenum` | SRVSVC | Enumerate SMB sessions (often privileged) |
| `netfileenum` | SRVSVC | Enumerate remotely open files (often privileged) |
| `dsroledominfo` | LSARPC-DS | Primary-domain information |
| `dsenumdomtrusts` | LSARPC-DS | Enumerate trusted domains in an AD forest |
