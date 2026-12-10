# Local Cloud Storage

Recovering and validating credentials, account identifiers, and file-inventory artifacts left behind by local cloud sync clients and by local storage emulators. All techniques target the **host** filesystem, not the cloud API, and require either filesystem access to the target profile or offline triage of a forensic image.

## Section A — Local Storage Emulators (Azurite / Azure Blob Emulator)

### When to use
A containerized or developer-box Azure Blob emulator (Azurite, Azurite-based CI fixtures, `azurite` npm package, `mcr.microsoft.com/azure-storage/azurite`) is running, and you want to determine whether it holds data from a higher-privileged context.

### Preconditions
- Read access to the emulator's configuration or backup metadata (mounted volume, `data/` folder, or env of the emulator process).
- A reachable endpoint (default `http://127.0.0.1:10000` account `devstoreaccount1`, or the container's bridge/host IP) for the validation step.
- `az` CLI with `AZURE_STORAGE_ACCOUNT` / `AZURE_STORAGE_CONNECTION_STRING`, or `Storage`/`Azurite` client tooling.

### Actions

1. Identify the emulator process and its bound ports.
   ```bash
   ss -lntp | grep -E '10000|10001|10002'
   ps aux | grep -i azurite
   ```

2. Read the emulator's configuration for the account name and key. Check the container env, the mounted `azurite` data directory, and any `local.settings.json` / `.env` / compose file.
   ```bash
   docker inspect <container> --format '{{range .Config.Env}}{{println .}}{{end}}'
   grep -riE 'account(name)?|secret|access.?key' /opt/azurite /data 2>/dev/null
   ```

3. If the emulator is Azurite and was left with the well-known dev account, the Shared Key is:
   ```
   Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==
   ```
   Treat as dev-only default; it grants full Shared Key access to the matching account.

4. Validate the endpoint and the credentials together. A key alone proves nothing.
   ```bash
   export AZURE_STORAGE_ACCOUNT=devstoreaccount1
   export AZURE_STORAGE_KEY='Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='
   az storage blob list --account-name "$AZURE_STORAGE_ACCOUNT" --account-key "$AZURE_STORAGE_KEY" --auth-type key --output table
   az storage container list --account-name "$AZURE_STORAGE_ACCOUNT" --account-key "$AZURE_STORAGE_KEY" --auth-type key --output table
   ```
   Success criteria: endpoint reachable **and** the account/key pair is accepted (no `AuthenticationFailed`).

5. Enumerate containers and pull blobs whose names suggest secrets.
   ```bash
   az storage blob list --account-name "$AZURE_STORAGE_ACCOUNT" --account-key "$AZURE_STORAGE_KEY" --auth-type key \
     --container-name <container> --output tsv | awk '{print $1}'
   az storage blob download --account-name "$AZURE_STORAGE_ACCOUNT" --account-key "$AZURE_STORAGE_KEY" --auth-type key \
     --container-name <container> --name <blob> --file /tmp/blob.bin
   ```

6. Classify what a blob actually yields:
   - Azure/COS/etc. storage key or SAS → direct access to a higher-privileged resource; confirm the key works on the real (non-emulated) endpoint before reporting escalation.
   - SSH private key → **not** escalation by itself. The matching public key must be in the authorized_keys of the target identity *and* SSH must permit login for that user.
   - Generic token/password → validate against its service.

7. Do not print keys during routine enumeration; store in a secret file with `0600` and rotate after confirmed exposure.

### Notes
- Emulators on a Docker bridge network are often reachable from adjacent containers even when the port is unpublished externally — test from the host and from a sibling container.
- Shared Key authorization is account-wide: one key grants read/write/delete on every container in that account, so scope your claim accordingly.

## Section B — OneDrive (Windows)

### When to use
A Windows profile exists with a synced OneDrive folder, and you need the account's unique CID, sync volume, or a manifest of synced files.

### Preconditions
- Filesystem access to `C:\Users\<username>\AppData\Local\Microsoft\OneDrive` (or a mounted forensic image preserving the same path).
- `sqlite3` and a strings-capable viewer for offline analysis; no live Microsoft credentials needed.

### Actions

1. Enumerate the OneDrive tree and locate the diagnostic log.
   ```powershell
   Get-ChildItem -Recurse -Force "$env:LOCALAPPDATA\Microsoft\OneDrive" | Select-Object FullName,Length,LastWriteTime
   Get-Content "$env:LOCALAPPDATA\Microsoft\OneDrive\logs\Personal\SyncDiagnostics.log"
   ```

2. Extract from `SyncDiagnostics.log`:
   | Field | Use |
   |---|---|
   | CID | Unique OneDrive user ID — pivot value |
   | Size in bytes | Sync volume footprint |
   | Creation date / Modification date | Timeline anchors |
   | Number of files in the cloud / in the folder | Completeness check |
   | Report generation time | Log freshness |
   | Size of the OS HD | Host sizing context |

3. Pivot on the CID: search the whole profile for files named after it.
   ```powershell
   Get-ChildItem -Path C:\Users -Recurse -Force -ErrorAction SilentlyContinue -Include "$cid.ini","$cid.dat"
   ```
   ```bash
   find /mnt/evidence/Users -iname '*<CID>*' -o -iname '<CID>.ini' -o -iname '<CID>.dat'
   ```

4. Inspect `<CID>.ini` / `<CID>.dat` for synced file names, path fragments, and account labels. Parse `.dat` with a strings pass first:
   ```bash
   strings -n 6 /mnt/evidence/Users/<user>/AppData/Local/Microsoft/OneDrive/<CID>.dat | head -200
   ```

5. Record the CID as the account-unique identifier; it survives password changes and can be used to tie the profile to a tenant identity.

## Section C — Google Drive for Desktop (Windows)

### When to use
Legacy Google Drive Backup and Sync client artifacts are present and you need the account email, shared-folder paths, client version, or a file inventory with checksums.

### Preconditions
- Access to `C:\Users\<username>\AppData\Local\Google\Drive\user_default`.
- `sqlite3` (read-only mode) for the databases.

### Actions

1. Inventory the client directory.
   ```powershell
   Get-ChildItem -Recurse -Force "$env:LOCALAPPDATA\Google\Drive\user_default" | Select-Object FullName,Length
   ```

2. Read the sync session log (client sync sessions plus file create/modify/delete events).
   ```powershell
   Get-Content "$env:LOCALAPPDATA\Google\Drive\user_default\sync_log.log"
   ```

3. Query the live inventory database (`Cloud_graph\Cloud_graph.db`, table `cloud_graph_entry`) for synced names, modified time, size, MD5.
   ```bash
   sqlite3 'file:/mnt/evidence/.../Cloud_graph.db?mode=ro&immutable=1' \
     'select name, modified_time, size, md5 from cloud_graph_entry limit 100;'
   ```

4. Query the snapshot database for **removed** records (`snapshot.db`, table `cloud_entry`) — deleted files often retain filenames, timestamps, sizes, checksums.
   ```bash
   sqlite3 'file:/mnt/evidence/.../snapshot.db?mode=ro&immutable=1' \
     'select name, modified_time, size, md5 from cloud_entry limit 100;'
   ```

5. Extract account and configuration from `Sync_config.db`.
   ```bash
   sqlite3 'file:/mnt/evidence/.../Sync_config.db?mode=ro&immutable=1' '.tables'
   sqlite3 'file:/mnt/evidence/.../Sync_config.db?mode=ro&immutable=1' 'select * from data;'
   ```
   Expected content: account email address, shared-folder paths, Google Drive client version.

6. Use MD5 checksums from `cloud_graph_entry` to confirm whether a local copy still matches the cloud version (integrity / tamper check), and to fingerprint files copied to other locations.

## Section D — Dropbox (Windows)

### When to use
Dropbox client artifacts exist on a Windows host and you need the account email, `host_id`, the synced file inventory, deleted-file history, or shared-folder mounts.

### Preconditions
- Access to the user's profile hive (`NTUSER.DAT`) and the SYSTEM/SECURITY hives.
- A DPAPI-capable decryptor (e.g. `DataProtectionDecryptor`) for the DPAPI-protected key.
- `sqlite3` with the `-k` keyfile option for `.dbx` decryption.
- The Windows user's password (used as the PBKDF2 passphrase).
- Windows-specific: DPAPI master keys live under `C:\Users\<user>\AppData\Roaming\Microsoft\Protect\<SID>`.

### 1. Collect the encrypted databases
| Path | Location |
|---|---|
| `AppData\Local\Dropbox` | Base install dir |
| `AppData\Local\Dropbox\Instance1` | Active instance dir |
| `AppData\Roaming\Dropbox` | Roaming state |

Databases: `Sigstore.dbx`, `Filecache.dbx`, `Deleted.dbx`, `Config.dbx`. The `.dbx` extension means encrypted; the scheme is DPAPI-backed.

### 2. Export the DPAPI-encrypted Dropbox key
Export the `Software\Dropbox\ks\client` key as **binary** from `NTUSER.DAT`:
```bash
reged -x /mnt/evidence/Users/<user>/NTUSER.DAT 'Software\Dropbox\ks\client' /tmp/dropbox_ks_client.reg
```
```powershell
reg export "HKCU\Software\Dropbox\ks\client" C:\Windows\Temp\dropbox_ks_client.reg /y
```

### 3. Gather the DPAPI inputs
- SYSTEM and SECURITY hives (from `%SystemRoot%\System32\config` or the image).
- DPAPI master keys: `C:\Users\<user>\AppData\Roaming\Microsoft\Protect`.
- The Windows user's username and password.

### 4. Recover the DPAPI primary key
Run `DataProtectionDecryptor` with the exported key blob, the master-key directory, and the hives. A successful run reports the **primary key** needed for the next step.

### 5. Derive the final database key
Derivation parameters used by Dropbox for the `.dbx` payload key:
| Parameter | Value |
|---|---|
| Entropy | `d114a55212655f74bd772e37e64aee9b` |
| Salt | `0D638C092E8B82FC452883F95F355B8E` |
| Algorithm | PBKDF2 |
| Iterations | `1066` |

In a password-derivation tool (e.g. CyberChef), place the recovered primary key as the *passphrase* and derive with the salt/iteration/entropy values above to obtain the final hex key. Note the DPAPI entropy must also be supplied to the decryptor; if the derived output is wrong, the entropy is the usual cause.

### 6. Decrypt and read the databases
```bash
sqlite -k config.dbx ".backup config.db" #This decompress the config.dbx and creates a clear text backup in config.db
```
Repeat per database (`filecache.dbx`, `deleted.dbx`, `sigstore.dbx`).

### 7. Extract from `Config.db`
| Column | Meaning |
|---|---|
| Email | Account email of the user |
| usernamedisplayname | Display name |
| dropbox_path | Local Dropbox root path |
| Host_id | Hash used to authenticate to the cloud (revocable only from the web) |
| Root_ns | User identifier |

### 8. Extract from `Filecache.db`
Table `File_journal` — primary inventory:
| Column | Meaning |
|---|---|
| Server_path | Path inside the server (prefixed with the client `host_id`) |
| local_sjid | File version |
| local_mtime | Modification date |
| local_ctime | Creation date |

Supporting tables:
| Table | Content |
|---|---|
| `block_cache` | Hashes of all Dropbox files and folders |
| `block_ref` | Links `block_cache` hashes to `file_journal` file IDs |
| `mount_table` | Shared folders |
| `deleted_fields` | Deleted-file records |
| `date_added` | Addition timestamps |

### 9. Pivot
- Grep `File_journal.server_path` for secret-like names (`id_rsa`, `*.pem`, `credentials`, `*.kdbx`, `.env`, `token`).
- Use `host_id` + `server_path` to reconstruct the exact cloud-side path for out-of-band verification.
- `Host_id` cannot be revoked locally; if the account is live, report it for cloud-side revocation.

## Section E — Quick Triage Matrix

| Artifact | Path | Key output | Credential material? |
|---|---|---|---|
| Azurite config / env | container env, `/data` | account name + Shared Key | Yes (dev default) |
| OneDrive `SyncDiagnostics.log` | `...\OneDrive\logs\Personal\` | CID, file counts, timeline | No (identifier only) |
| OneDrive `<CID>.ini/.dat` | `...\OneDrive\` | synced file names | Occasionally (config values) |
| `sync_log.log` | `...\Google\Drive\user_default\` | session + file events | No |
| `Cloud_graph.db` | `...\Google\Drive\user_default\` | names, mtime, size, MD5 | No |
| `snapshot.db` | `...\Google\Drive\user_default\` | deleted-file records | No |
| `Sync_config.db` | `...\Google\Drive\user_default\` | account email, shared paths, version | No |
| Dropbox `Config.dbx` | `AppData\{Local,Roaming}\Dropbox` | email, host_id, root_ns | host_id = auth material |
| Dropbox `Filecache.dbx` | `AppData\Local\Dropbox\Instance1` | full file inventory, versions | No |
| Dropbox `Deleted.dbx` | `AppData\Local\Dropbox\Instance1` | deletion history | No |

## Section F — Reporting Rules

| Claim | Requires |
|---|---|
| "Emulator key grants access" | Endpoint reachable **and** key accepted **and** a blob read returned real data |
| "Credential escalation" | The recovered credential authenticates to a **higher-privileged** identity (verified login/role check) |
| "SSH access gained" | Private key **and** public key present in target's authorized_keys **and** a successful SSH session |
| "File was exfiltrated" | Verified content match (MD5/SHA-256) between cloud entry and local artifact |
| "Account compromised" | Live cloud authentication or a revocable token (e.g. `host_id`) confirmed valid |

- Redact keys, `host_id`, and `Root_ns` in the report body; include only a hash or a screenshot reference.
- Timeline: keep client-reported mtime/ctime, sync-log timestamps, and DB `date_added` in separate columns so cloud-side vs. local-side edits are distinguishable.
- Handle extracted `.dbx` plaintext backups as evidence — delete the working copies after hashing.
- Rotate any confirmed-exposed key: Azurite/Storage keys, `host_id` (via web account), and any application secrets found in blobs.
