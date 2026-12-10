# Apache Cassandra Pentest Field Playbook

## Scope & Ports

| Port | Protocol | Notes |
|---|---|---|
| 9042/tcp | Native CQL | Primary target on Cassandra 3.x+ (native protocol v3/v4, v5-beta on 4.x) |
| 9160/tcp | Legacy Thrift RPC | Disabled by default since Cassandra 3.11; enabled on 2.x and early 3.x |

Baseline fingerprint:

```
PORT STATE SERVICE REASON
9042/tcp open cassandra-native Apache Cassandra 3.10 or later (native protocol versions 3/v3, 4/v4, 5/v5-beta)
9160/tcp open cassandra syn-ack
```

## Tooling & Preconditions

| Requirement | Detail |
|---|---|
| `cqlsh` | Ships with Cassandra; connects to a single node over native protocol |
| Standalone `cqlsh` | `python3 -m pip install cqlsh` — version compatibility guaranteed only against the Cassandra release it shipped with |
| Authentication | `AllowAllAuthenticator` = no credentials (default in older releases); `PasswordAuthenticator` / LDAP / Kerberos require valid login |
| TLS | `native_transport_port` with `client_encryption_options.enabled=true` blocks plaintext cqlsh |
| Thrift | `start_thrift=true` in `cassandra.yaml` (pre-3.11); `thrift_server_type`, `rpc_address` determine reachability |

## When to use: connect to the native CQL endpoint

1. Attempt an unauthenticated connection — if `AllowAllAuthenticator` is active, you are in immediately with no credential guessing.
2. If prompted for credentials, use the `cqlsh` prompt's `List role` / `List users` commands to enumerate logins, then attempt each discovered role.
3. Query `system.local` for cluster metadata:

```
SELECT cluster_name, data_center, rack, partitioner, native_protocol_version, release_version FROM system.local;
```

4. On 2.x/3.x with Thrift exposed, also pull the Thrift version field:

```
SELECT thrift_version FROM system.local;
```

## When to use: enumerate keyspaces

1. Try the modern schema table first (Cassandra 3.0+):

```
SELECT keyspace_name FROM system_schema.keyspaces;
```

2. Fall back to the legacy table on Cassandra 2.x and older:

```
SELECT keyspace_name FROM system.schema_keyspaces;
```

3. Use `DESCRIBE` for a fuller listing:

```
DESCRIBE KEYSPACES;
DESCRIBE KEYSPACE ;
DESCRIBE KEYSPACE system_auth;
```

## When to use: read role metadata

Precondition: the connected role is authorized to read the auth keyspace.

1. Pull role names and privileges:

```
SELECT role, is_superuser, can_login FROM system_auth.roles;
```

2. On older releases where `system_auth.roles` is a wide-row table, a full select may return credential material:

```
SELECT * FROM system_auth.roles;
```

3. Credential material location depends on the configured auth backend: `system_auth.roles` for `PasswordAuthenticator`, and LDAP/Kerberos backends hold no local password hashes.

## When to use: mine application tables

Precondition: enumeration already showed the keyspace and table names. Adapt names to the discovered schema — `logdb` / `configuration` are not built-in keyspaces.

```
SELECT * FROM logdb.user_auth;
SELECT * FROM logdb.user;
SELECT * FROM configuration."config";
```

Prioritize tables whose names indicate credentials, sessions, tokens, config, or PII.

## When to use: recover data via non-CQL paths

| Path | Precondition | Action |
|---|---|---|
| Thrift on 9160 | Thrift enabled and reachable | Use a Thrift-compatible client bound to the server's API version; inspect for legacy/unauthenticated access |
| SSTable files | Local shell on a node, or an exposed file path | `sstabledump` / `sstableloader` against `data/*/table-*/` for plaintext-at-rest material |
| Backup/restore dirs | Same | `sstableloader` dumps rows from `backup/*` snapshots |

## When to use: exploit disabled authorization

1. Authenticate as any low-privilege role.
2. Enumerate data centers and per-keyspace grants:

```
LIST ALL PERMISSIONS OF <role>;
LIST ALL PERMISSIONS OF <role> ON KEYSPACE <keyspace>;
```

3. Test read on sensitive keyspaces and write on audit/log tables — unlogged, unencrypted keyspaces often grant `CREATE` to all roles.
4. Check whether the role is a superuser (superuser bypasses all authorization):

```
SELECT role, is_superuser FROM system_auth.roles;
```

## When to use: check for TLS and cleartext exposure

| Check | Action |
|---|---|
| Plaintext listener on 9042 | `cqlsh 9042` connects without a CA requirement → traffic and credentials are cleartext |
| TLS-only listener | `cqlsh 9042 --ssl --certfile client.crt --keyfile client.key --cafile ca.crt` |
| Client encryption flags | `native_transport_port`, `client_encryption_options.enabled`, `require_client_auth` |

## When to use: probe the cluster topology

1. Find peers — nodes are visible to any authenticated or unauthenticated client via `system.peers` / `system.local`:

```
SELECT peer, data_center, host_id, listen_address, rpc_address FROM system.peers;
```

2. Map keyspaces to node placement:

```
SELECT * FROM system.size_estimates;
```

3. Use node count and replication factors to judge blast radius of a compromise; a single node often holds full replicas of small keyspaces.

## When to use: run automated service detection

Caveat: the Nmap `cassandra-info` script's documented example targets the legacy Thrift service on 9160. It is not a substitute for CQL enumeration on 9042.

```
nmap -sV --script cassandra-info -p 9042,9160 <target>
```

## When to use: pivoting through exposed search indexes

| Signal | Action |
|---|---|
| `port:9160 Cluster` | Legacy Thrift cluster endpoint — try Thrift clients and 9160-only tooling |
| `port:9042 "Invalid or unsupported protocol version"` | Native protocol present; use a `cqlsh` matching the server's `native_protocol_version` |

## When to use: leaving persistence or evidence-free access

Precondition: write access to a non-system keyspace.

1. Create a dedicated keyspace and table instead of writing into application tables:

```
CREATE KEYSPACE IF NOT EXISTS pen_test WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1};
CREATE TABLE pen_test.marker (id int PRIMARY KEY, note text);
INSERT INTO pen_test.marker (id, note) VALUES (1, 'operator');
```

2. Clean up after the engagement:

```
DROP KEYSPACE pen_test;
```

3. Avoid creating triggers or UDFs on production keyspaces — they execute with cluster-wide effects and can be detected by the application.
