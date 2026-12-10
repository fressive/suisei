# Memcache (11211) Field Playbook

## Protocol Basics

| Item | Value |
|---|---|
| Default port | 11211/tcp (also 11211/udp for amplification) |
| Transport | TCP text protocol; optional binary protocol with SASL |
| Auth | SASL exists in the binary protocol but is **off by default** — assume any reachable listener is open |
| Default max item size | 1 MiB (adjustable with `-I`; do not infer version from the default) |
| Data model | Opaque key/value strings, organized into slab classes by item size |
| Replication | None in upstream Memcached; third-party only (`repcached`, `yrmcds`, `twemproxy`, Couchbase memcached interface) |

## When to use

Reach for these techniques when a host exposes 11211 and you need to prove impact: credential reuse, privilege escalation via cached session material, or amplification exposure. Confirm the service identity and configuration before touching the cache.

## Preconditions and Guardrails

- Reachability from the shell's network namespace is **not** proof of a valid credential.
- Separate four facts: (1) listener reachable, (2) auth permits access, (3) value is a current credential, (4) a higher-privileged account accepts it. A key named `user`/`passwd`, or a bind to `127.0.0.1`, proves none of steps 3–4.
- Check the service identity and config first (`systemctl cat memcached`, `/etc/sysconfig/memcached`, `-S`/`-Y`/`-U` flags).
- Do **not** query the cache during passive host inventory; read passively, then act.
- Keep key values out of shared enumeration output; store them locally and reference by path.
- A later container-runtime group transition is a separate permission boundary — do not conflate it with cache read access.
- `stats cachedump` is an unofficial, version-sensitive diagnostic. `lru_crawler metadump` is non-blocking but can emit huge output.
- Do not run `peep` (it can freeze the Memcached process) against production without explicit authorization and an outage plan.

## Baseline Service Identification

**When to use:** First step on any discovered 11211 listener, before enumerating keys.

```bash
echo "version" | nc -vn -w 1 11211
echo "stats" | nc -vn -w 1 11211
echo "stats slabs" | nc -vn -w 1 11211
echo "stats items" | nc -vn -w 1 11211
```

Interpretation table:

| Output | Meaning |
|---|---|
| `STAT pid <n>` | Confirms a real memcached; banner matches Shodan query `port:11211 "STAT pid"` |
| `STAT version 1.6.x` | Use `lru_crawler metadump` |
| `STAT version 1.4.x` < 1.4.31 | Use `stats cachedump <slab> <limit>` |
| `STAT curr_items 0` | Empty cache; no key-based path |
| `STAT auth_enabled` / SASL errors | Auth is on — credentials required |

## Key Enumeration (pre-1.4.31: stats cachedump)

**When to use:** memcached < 1.4.31 and you need key names grouped by slab class.

1. List slab classes: `stats slabs` — note each `chunk size` and active slab IDs.
2. For each slab class with `active_slabs`/in-use chunks, dump keys:

```bash
echo "stats cachedump 1 1000" | nc -vn -w 1 11211
```

3. Parse `ITEM <key> [size b; <exptime> s]` lines; collect the key names only.
4. Fetch a specific value: `get <key>`.

Limits to record in notes: keys only dump per slab class; one page per slab class ≈ 1 MB of data; output is truncated relative to multi-GB caches.

## Key Enumeration (1.4.31+: lru_crawler metadump)

**When to use:** memcached >= 1.4.31 — non-blocking metadata enumeration across all slab classes.

1. Preview the first record only (avoid buffering gigabytes):

```bash
echo 'lru_crawler metadump all' | nc 127.0.0.1 11211 | head -1
```

2. Filter for a specific key pattern by streaming, not by saving the full dump:

```bash
echo 'lru_crawler metadump all' | nc 127.0.0.1 11211 | grep ee6ba58566e234ccbbce13f9a24f9a28
```

3. Extract key names only, dropping the trailing metadata:

```bash
echo 'lru_crawler metadump all' | nc 127.0.0.1 11211 | awk '{print $2}' | sort -u > /tmp/mc_keys.txt
```

4. Retrieve a chosen value by name: `get <key>`.

## Slab Class Behaviour

**When to use:** You need to understand why a key is missing, or which slab to target for a specific item size.

1. Run memcached with `-vv` to see slab layout (labelled: `slab class 1: chunk size 96 perslab 10922`).
2. `stats slabs` → active chunk counts, total pages, used chunks per class.
3. `stats items` → per-class item counts, evictions, and item lifetimes.
4. Map observed value sizes to slab classes; items of similar size share a class.

```bash
set mykey 0 60 1
1
STORED
```

## Value Retrieval

**When to use:** You have a key name and need the payload to test credential reuse.

```bash
echo "get mykey" | nc -vn -w 1 11211
```

- `get` with no key returns the first stored item — use only when you have no key list.
- Values are opaque bytes; treat contents as untrusted (do not pipe to a shell).
- Store retrieved values locally with restrictive permissions:

```bash
umask 077; echo "get <key>" | nc -vn -w 1 11211 > /tmp/mc_val_<key>.bin
```

## Dumping Tools

**When to use:** You need complete key/value coverage beyond `stats cachedump`/`metadump` limits.

| Tool | Install / Run | Output |
|---|---|---|
| libmemcached-tools (`memcstat`) | `sudo apt install libmemcached-tools` → `memcstat --servers=127.0.0.1` | Server stats |
| libmemcached-tools (`memcdump`) | `memcdump --servers=127.0.0.1` | All item keys |
| libmemcached-tools (`memccat`) | `memccat --servers=127.0.0.1` | Item values |
| PHP memcached ext | `sudo apt-get install php-memcached` → see snippet below | All keys |
| Perl `memdump` (CPAN, libmemcached) | `memdump --servers=127.0.0.1` | Keys and values |
| Ruby script / PHP script (LZone) | Vendor one-liners | Keys only |
| `peep` (libmemcached) | **Freezes the process — prod only with authorization** | Full dump |

```bash
php -r '$c = new Memcached(); $c->addServer("localhost", 11211); var_dump( $c->getAllKeys() );'
```

Note: `getAllKeys()` is deprecated in newer php-memcached; use `getAllKeys()`/`getStats` fallback or the text protocol if it errors.

## Writing Items and Expiration Semantics

**When to use:** You need to plant a token, test key behaviour, or verify write access (a write on a cache used by a privileged app can be an auth bypass vector).

Protocol: `set <key> <flags> <exptime> <bytes>` then the data block, then `STORED`.

```bash
set my_key 0 2592000 1
1
```

Expiration rules:

| `exptime` value | Interpretation |
|---|---|
| `0` | Never expire |
| `1`–`2592000` | Relative seconds (max 30 days) |
| `> 2592000` | Absolute Unix timestamp; a past timestamp expires immediately |

Never set a timeout > 30 days expecting relative seconds. Also note: item size must be within the `-I` limit (default 1 MiB).

## Automation and Probing

**When to use:** Fleet-wide discovery, quick triage, or checking for abuse potential.

```bash
nmap -n -sV --script memcached-info -p 11211
```

```bash
msfconsole
msf > use auxiliary/gather/memcached_extractor
msf > run
msf > use auxiliary/scanner/memcached/memcached_amp
msf > run
```

Treat the amplification check as an exposure assessment — report it, do not execute a volumetric attack without written authorization.

## Key Disappearance and Counter Behaviour

**When to use:** A key you expect vanishes, or you need reliable counters.

1. `incr`/`decr` semantics are implementation- and version-sensitive.
2. If `incr` removes the key in the tested build, recreate it with `add` or `set` and confirm `STORED` before relying on counter behaviour.
3. Verify by re-reading: `get <key>` and `stats items`.

## Impact Verification Path

**When to use:** You suspect a cached value is a live credential for a higher-privileged account.

1. Extract candidate keys (see enumeration sections); prefer names indicating sessions/tokens over generic ones.
2. Decode locally (base64/JSON) and map each candidate to the account it claims.
3. Test the credential against the target service using the credential's native auth mechanism, not a guess.
4. Record the four facts separately: reachable → auth permits → value is current → privileged account accepts.
5. Only escalate with evidence from step 4; a key name alone is not impact.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `ERROR` on `stats cachedump` | >= 1.4.31 removed it | Use `lru_crawler metadump all` |
| Key missing after `set` | exptime was an absolute past timestamp | Rewrite with relative value ≤ 2592000 |
| Item rejected, size error | Item > `-I` limit (default 1 MiB) | Split the payload; do not assume version from default |
| Only ~1 MB of keys visible | One page per slab class | Use metadump or `memcdump` |
| `Connection reset` mid-dump | Output flood / server limits | Stream with `head`/`grep`; reduce rate |
| `NOT_STORED` | Key exists with add semantics, or flags/exptime conflict | Use `set` / `replace` deliberately |
| `Authentication required` | SASL enabled | Supply SASL creds via binary protocol; note as restricted exposure |
