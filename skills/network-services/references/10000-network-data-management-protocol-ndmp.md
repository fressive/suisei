# NDMP (10000/TCP) Field Playbook

## NDMP Service Identification

**When to use:** Target exposes10000/tcp and you need to confirm NDMP, identify the vendor/build, and check whether the data path is reachable.

| Step | Action | Command |
|---|---|---|
| 1 | Confirm TCP service is open | `nmap -n -sV -p 10000 <target>` |
| 2 | Fingerprint NDMP version + list remote filesystems | `nmap -n -sV --script "ndmp-fs-info or ndmp-version" -p 10000 <target>` |
| 3 | Correlate with internet-wide exposure data | Shodan query: `port:10000 ndmp` |

**Notes on interpretation**
- NDMP separates control plane (backup application ↔ data server) from data path (data server ↔ tape/backup server). A controlled, authenticated backup session does not mean the data path is restricted — the path may be reachable directly between hosts.
- If the data path is reachable and unauthenticated, backup data can be moved without the controlling application in the loop, and job control (and its logging/authorization) can be bypassed.
- IANA registers `ndmp` for both TCP and UDP; the Nmap scripts above only exercise TCP.

## Nmap NDMP Script Details

**When to use:** You need to know what the default-category scripts return before deciding on next steps.

| Script | Category | Output | Interpretation |
|---|---|---|---|
| `ndmp-version` | default, discovery, safe | NDMP protocol version | Version string only; no auth required on many appliances |
| `ndmp-fs-info` | default, discovery, safe | Remote filesystem/volume list | Filesystem enumeration is often permitted pre-auth; volumes may contain sensitive backup sets |

Both scripts are non-intrusive (`safe`): no state change, no data transfer.

## Volume Enumeration Interpretation

**When to use:** `ndmp-fs-info` returns volume names, and you need to decide which paths to pursue next.

Common response fields:
- Volume / filesystem names and sizes
- Backup session or dataset labels
- Server-side path prefixes

Treat enumerated volume labels as reconnaissance output only. Prioritize volumes whose names suggest backup media, configuration exports, or credential stores when scoping follow-up.

## Preconditions for Deeper NDMP Testing

**When to use:** Before attempting any NDMP session, establish whether the target actually enforces authentication.

| Precondition | How to establish | If absent |
|---|---|---|
| Target reachable on 10000/TCP | `nc -zv <target> 10000` | No further NDMP steps apply |
| NDMP auth enabled | Attempt a session; observe challenge/authentication response | Anonymous/unauthenticated sessions are often accepted — treat any data access as critical |
| Control plane vs. data path isolation | Compare host running backup app vs. volume-serving host | Direct data-path access bypasses the controlling application's authorization and audit trail |
| Version/known-issue relevance | Record exact version string from `ndmp-version` | Version-dependent steps only apply to the identified build |

**Why the version matters:** NDMP implementation behavior varies by vendor (Symantec/Veritas Backup Exec, NetBackup, and third-party data servers differ in auth handling, session privilege checks, and what `ndmp-fs-info` exposes). Any technique that relies on permissive behavior must be re-verified against the exact version observed — do not assume behavior from a different appliance.

## Triage Outcomes

**When to use:** After enumeration, decide severity and next action.

| Observation | Assessment | Next step |
|---|---|---|
| Port closed / filtered | No NDMP exposure | Move on |
| `ndmp-version` succeeds, `ndmp-fs-info` denied | Partial exposure; version disclosure only | Low/info; continue hunting other ports |
| `ndmp-fs-info` returns volume list | Filesystem disclosure without auth | Medium; escalate — attempt session establishment |
| Authenticated backup session accepted with weak or absent credentials | Unauthorized data access | Critical; escalate immediately |
| Data path reachable independent of control plane | Architecture bypass; data can move outside the application's authorization and logging | Critical; escalate immediately with both paths documented |

## Escalation Notes

**When to use:** Writing up an NDMP finding.

Document:
- Exact NDMP version string and server product banner
- Full command lines used and raw output
- Whether authentication was enforced, and by which component
- Which host served the data path versus which controlled the job (these are frequently different systems, and both must be listed as in-scope assets)

## Related Exposure Checks

**When to use:** NDMP is rarely the only backup protocol on a host; backup-related ports frequently co-exist.

```bash
# Quick sweep for backup/management protocols on the same host
nmap -n -p 10000,10001,111,873,990,1378,9000,27017<target>
```

Common neighbors: NDMP (10000), Veritas backup port (11111), NetBackup (13782), Bacula director (9101), SSH-tunneled backups (22).

## Operational Hygiene

**When to use:** Running NDMP probes against production backup infrastructure.

- NDMP data path transfers can be large and bypass application-level rate limits; keep any transfer scoped and time-boxed.
- Prefer read-only enumeration (`safe` scripts) until authorization, session establishment, and path semantics are understood.
- Do not invoke session-closing, suspend, or abort operations during triage — these can interrupt live backup jobs.
- Record every volume name returned; it feeds the asset inventory and scope list.
]<]minimax[>[</content>]<]minimax[>[</invoke>
]<]minimax[>[</tool_call>
