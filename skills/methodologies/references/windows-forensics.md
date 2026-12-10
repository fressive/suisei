## Windows Notification Database

**When to use:** Recovering toast/notification content and delivery timing for a user profile (phishing delivery, covert channel, notification-based C2 callback visibility).

**Preconditions:** Access to the offline image or a mounted copy of the user profile. Early Windows 10 (pre-1607) and 1607+ use different DB names.

| Release | Path | Container |
|---|---|---|
| Pre-1607 | `%LOCALAPPDATA%\Microsoft\Windows\Notifications\appdb.dat` | SQLite |
| 1607+ | `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db` | SQLite |

**Actions**
1. Copy the file out of the image; never parse in place.
2. Open with any SQLite reader (sqlite3, `MauiView`/`Plaso`).
3. Query the `Notification` table: payload text, `Time`/timestamp fields.
4. Treat retention and field coverage as release- and policy-dependent — absence of a record is not absence of the notification.

```bash
sqlite3 wpndatabase.db "select * from Notification;"
```

## Windows Timeline

**When to use:** Building a user-activity timeline (documents opened, apps used) when a plain file timeline is too thin.

**Preconditions:** Activity History enabled and populated; coverage depends on the app and Windows build.

**Path:** `%LOCALAPPDATA%\ConnectedDevicesPlatform\<id>\ActivitiesCache.db` (SQLite).

**Actions**
1. Locate all `ActivitiesCache.db` files under the profile.
2. Parse with `WxTCmd` (also handles the Timeline export format), or open the DB read-only in SQLite.
3. Review output in Timeline Explorer.

```bash
WxTCmd.exe -d C:\Users\student\Desktop\Timeline --csv C:\Users\student\Desktop\Timeline
```

## Windows Recall Snapshots (Copilot+ PCs)

**When to use:** Screen-capture-based investigation of a Windows 11 Copilot+ host where Recall may be enabled.

**Preconditions:** Recall is **opt-in** on supported Copilot+ PCs. Released builds encrypt snapshots and the index with keys bound to Windows Hello + a VBS enclave — an offline copy of the store is **not** a readable SQLite DB. The 2024 preview and released builds differ; do not assume plaintext access. PoC (`TotalRecall Reloaded`) was documented on Windows 11 **ARM64** — verify build/architecture compatibility first.

**Actions**
1. Confirm the host is a Copilot+ PC and Recall is enabled in Settings > Privacy & security > Windows Recall.
2. Live path only: same-user `AIXHost.exe` rendering process exposes Recall COM interfaces; the PoC injects a DLL into that process and calls them.
3. Full-history extraction **requires the user to authenticate with Windows Hello** — this is not an offline decryption and not a Hello bypass.
4. Run the PoC for the most recent capture and settings (no Hello prompt):

```bash
totalrecall.exe --preauth
```

5. If the user is present, wait for them to open Recall and authenticate, then extract screenshots, OCR text, and per-capture metadata (app/window context):

```bash
totalrecall.exe --wait
```

6. Results land under a timestamped `extraction_*` directory. Treat output as build-dependent; it does not prove Recall was on or that a given screen was captured.

## Alternate Data Streams (Zone.Identifier)

**When to use:** Determining the origin URL of a downloaded file (drive-by download, phishing link chain).

**Preconditions:** Mark-of-the-Web applied by the producing app and system policy.

**Actions**
1. Enumerate streams on the file of interest.
2. Read the `Zone.Identifier` stream for `ZoneId`, `ReferrerUrl`, `HostUrl`.

```cmd
dir /r "C:\Users\student\Desktop\file.exe"
type "C:\Users\student\Desktop\file.exe:Zone.Identifier"
```

## Recycle Bin

**When to use:** Recovering deleted files and their original paths/times.

**Preconditions:** Vista+ layout; the Recycle Bin of the drive whose files were deleted.

**Path:** `<drive>:\$Recycle.bin\<SID>\` — `$I{id}` (info: original path, deletion time) and `$R{id}` (content).

**Actions**
1. Acquire `$Recycle.bin` from the image.
2. Run Rifiuti2, picking the build matching the target Windows release, to extract original path + deletion time.
3. Hash `$R{id}` content before parsing.

```cmd
.\rifiuti-vista.exe C:\Users\student\Desktop\Recycle
```

## Volume Shadow Copies

**When to use:** Retrieving files overwritten after the incident, or artifacts from a prior boot state.

**Preconditions:** VSS must have been enabled with snapshots retained. A shadow copy is **not** a substitute for a forensic image.

**Actions**
1. Mount the image with a forensic mounter that exposes shadow copies (e.g. `vshadow`/`libvshadow`).
2. Enumerate snapshots with ShadowCopyView; browse or copy files out of each snapshot.
3. Read VSS exclusion config for backup skips:
   - `HKLM\SYSTEM\CurrentControlSet\Control\BackupRestore`
   - `HKLM\SYSTEM\CurrentControlSet\Services\VSS`
4. Cross-check snapshot creation times against event logs (System / VSS provider) and `SRUDB.dat`.

```cmd
ShadowCopyView.exe C:
```

## Office AutoRecover / Autosave

**When to use:** Recovering unsaved documents (intent, staging of data, or draft content).

**Preconditions:** AutoRecover enabled; the effective path differs per Office version and per File > Options > Save path.

**Default Word path:** `%APPDATA%\Microsoft\Word` (verify the configured path in the app first; PowerPoint/Excel equivalents vary).

**Actions**
1. Enumerate `%APPDATA%\Microsoft\<Office app>` for `.asd`, `.wbk`, `.tmp` files.
2. Compare the recovered content's times against the "last saved" time of the live document.

## Recent Documents (LNK)

**When to use:** Showing a user accessed a file/folder, and recovering the target path of a since-removed file.

**Preconditions:** Shortcut creation is automatic on open/access; it is **not** proof that a specific user opened the file.

**Paths**
- Win7–Win10: `%APPDATA%\Microsoft\Windows\Recent\`
- Office: `%APPDATA%\Microsoft\Office\Recent\`

**Actions**
1. Collect `.lnk` files from both locations (folder access also creates links for parent folders).
2. Parse with a documented CLI parser (LECmd). `LinkParser` documentation was unavailable — treat it as a legacy fallback only.
3. Export to CSV for triage.

```cmd
LECmd.exe -d C:\Users\student\Desktop\LNKs --csv C:\Users\student\Desktop\LNKs
```

**Timestamp semantics** — two distinct sets, never mix them:

| Field | Refers to |
|---|---|
| `FileModifiedDate` / `FileAccessDate` / `FileCreationDate` | Target file |
| `LinkModifiedDate` / `LinkAccessDate` / `LinkCreationDate` | The `.lnk` file itself |

Do not read link creation as "first use" or link modification as "last use" without corroboration.

## Jump Lists

**When to use:** Showing which documents or tasks an application handled, including ones deleted from disk.

**Preconditions:** Per-application, per-user; automatic or custom lists.

| Type | Path | Naming |
|---|---|---|
| Automatic | `%APPDATA%\Microsoft\Windows\Recent\AutomaticDestinations\` | `{id}.automaticDestinations-ms` (id = app) |
| Custom | `%APPDATA%\Microsoft\Windows\Recent\CustomDestinations\` | app-defined entries |

**Actions**
1. Copy the `.automaticDestinations-ms` / `.CustomDestinations-ms` files out.
2. Parse with JumplistExplorer (also inspect with `JLECmd`).
3. Treat the tool's timestamps as belonging to the **jumplist file**, not to every listed target; correlate parsed entries with other artifacts.

## Shellbags

**When to use:** Recovering folder-navigation history and volume/container GUIDs (also used to correlate USB MTP temp folder GUIDs).

**Actions**
1. Load the per-user hives: `NTUSER.DAT` and `%LOCALAPPDATA%\Microsoft\Windows\UsrClass.dat` (ShellBags live in the user's UsrClass.dat class root).
2. Extract `BagMRU` / `Bags` / `MU` entries and the `ShellItem` structure (volume GUID, folder path, timestamps).
3. Note the volume identifier — it links shellbag records to a specific volume/USB device.

## USB Device Artifacts

**When to use:** Proving a USB device was connected and what was opened from it.

**Preconditions:** Availability differs per Windows version and application; corroborate, don't conclude from a single artifact.

**Artifacts to correlate**

| Artifact | Location |
|---|---|
| Windows Recent folder | `%APPDATA%\Microsoft\Windows\Recent\` |
| Office Recent folder | `%APPDATA%\Microsoft\Office\Recent\` |
| Jump Lists | `...\Recent\AutomaticDestinations\` |
| USB registry records | `HKLM\SYSTEM\CurrentControlSet\Enum\USB`, `...\Control\DeviceClasses\{...}` |
| SetupAPI log | `C:\Windows\inf\setupapi.dev.log` |
| Events | UserPnp 20001/20003, DriverFrameworks-UserMode 10000/10100, DeviceSetupManager/Admin 112 |

**Actions**
1. Parse `setupapi.dev.log` for the device's section start timestamp and driver installs; treat it as device-setup processing time, not an exact physical insertion time.
2. Extract USB device records from the SYSTEM hive and match serials/vendor IDs against the SetupAPI entries.
3. Run USBDetective over the image to correlate device records with LNK/Jump List/Recent artifacts.

```cmd
usbdetective.exe C:\Users\student\Desktop\image
```

**MTP caveat (Windows XP / Windows 7 MTP workflows, device-dependent):** some LNKs pointed at a `WPDNSE` folder instead of the original path; copies appear under `%LOCALAPPDATA%\Temp\WPDNSE\{FolderGUID}`; contents did not survive a restart in those tests, and the GUID correlates to shellbag data. Do not generalize.

## Plug and Play Cleanup (anti-forensics awareness)

**When to use:** Explaining why removable-device driver evidence disappeared.

**Preconditions:** Verify the local task definition and Windows build — XML and behavior are version-dependent.

**Task path:** `C:\Windows\System32\Tasks\Microsoft\Windows\Plug and Play\Plug and Play Cleanup`

| Component | Value / meaning |
|---|---|
| `pnpclean.dll` | Performs the cleanup |
| `UseUnifiedSchedulingEngine` | `TRUE` — uses the generic task scheduling engine |
| `MaintenanceSettings` Period | `P1M` — runs monthly during Automatic maintenance |
| `MaintenanceSettings` Deadline | `P2M` — retry in emergency maintenance after 2 consecutive failures |

Check the local task XML before assuming monthly cleanup or the 30-day inactive-driver targeting behavior.

## Windows Mail App

**When to use:** Recovering mail content, headers, and contacts from the new Windows Mail client.

**Preconditions:** Windows Mail store is ESE; work on a copy.

**Paths**
- Body content (auxiliary text/HTML): `%LOCALAPPDATA%\Comms\Unistore\data\3\` (numbered folder layout varies)
- Metadata/contacts: `%LOCALAPPDATA%\Comms\UnistoreDB\store.vol`

**Actions**
1. Copy `store.vol`; if the parser demands an `.edb` extension, rename **the copy only**.
2. Open with ESEDatabaseView; verify the table schema before assuming a `Message` table exists.
3. Extract message headers (sender IP, mail servers, `Date`, `References`, `In-Reply-To` message IDs) for thread association.

## Microsoft Outlook (PST) and MAPI

**When to use:** Recovering messages, contacts, and calendar items from an Outlook data file.

**Preconditions:** Data-file location depends on version and account type.

| Location | Notes |
|---|---|
| `%USERPROFILE%\Local Settings\Application Data\Microsoft\Outlook` | Windows XP |
| `%USERPROFILE%\AppData\Local\Microsoft\Outlook` | Modern |

**Actions**
1. Determine the profile and its configured data files:
   `HKCU\Software\Microsoft\Windows NT\CurrentVersion\Windows Messaging Subsystem\Profiles\Outlook`
2. Copy the PST/OST; hash before parsing.
3. Inspect with Kernel PST Viewer (PST) / Kernel OST Viewer (OST).
4. For MAPI properties, extract these canonical tags:

| Property | Meaning |
|---|---|
| `PidTagClientSubmitTime` | UTC time the client submitted the message |
| `PidTagConversationIndex` | Position within conversation thread |
| `PidTagEntryId` | Object identifier |
| `PidTagMessageFlags` | Submitted / read / unread / has-attachments flags |
| `PidTagLastVerbExecuted` | Last operation: open, reply, forward |

## Outlook Cached Exchange Mode (OST)

**When to use:** Recovering mail from an Exchange/M365 account's local cache.

**Preconditions:** Cached Exchange Mode applies to Exchange/M365 only — **not** POP or IMAP. Offline period default is commonly 12 months; size limits are separate settings.

**Actions**
1. Locate the OST referenced by the Outlook profile.
2. Parse with Kernel OST Viewer.

## Recovering Outlook Attachments

**When to use:** Locating attachments removed from messages but cached locally.

**Actions**
1. Search both legacy and modern cache locations.
2. Match cached file hashes against message attachments.

| Client | Path |
|---|---|
| Legacy Outlook/IE | `%LOCALAPPDATA%\Temporary Internet Files\Content.Outlook` |
| Outlook/IE11 | `%LOCALAPPDATA%\Microsoft\Windows\INetCache\Content.Outlook` |

## Thunderbird MBOX

**When to use:** Recovering mail from a Thunderbird profile.

**Preconditions:** Profile under `%APPDATA%\Thunderbird\Profiles`; folders are extensionless mbox files under account `Mail` or `ImapMail` directories.

**Actions**
1. Enumerate profile directories and locate `Mail`/`ImapMail` folders.
2. Extract the raw mbox, parse with any mbox reader, and pull headers for the same sender/thread analysis.

## Image Thumbnails

**When to use:** Confirming that a user viewed an image (including deleted images).

**Preconditions:** Cache type depends on OS and on folder/network policies — a `thumbs.db` may still be created for a UNC folder on some builds, but not on every version or policy.

| Context | Location | Parser |
|---|---|---|
| Windows XP | `thumbs.db` per folder | Thumbsviewer |
| Network/UNC folder | `thumbs.db` (policy-dependent) | Thumbsviewer |
| Vista+ | `%LOCALAPPDATA%\Microsoft\Windows\Explorer\thumbcache_*.db` | ThumbCache Viewer |

**Actions**
1. Acquire both `thumbs.db` files and the `Explorer` cache directory.
2. Parse with the matching tool and extract embedded image bytes; compare hashes against candidate files.

## Registry Hives

**When to use:** Nearly every artifact category below lives in or is corroborated by the registry.

**Preconditions:** Copy hives; parse offline.

| Hive | Path |
|---|---|
| Machine hives (HKLM) | `%WINDIR%\System32\Config` |
| User hive (HKCU) | `%USERPROFILE%\NTUSER.DAT` |
| Per-user shell/class data | `%LOCALAPPDATA%\Microsoft\Windows\UsrClass.dat` |
| Legacy backups | `%WINDIR%\System32\Config\RegBack\` |

Caveats: Windows 10 1803+ no longer auto-populates `RegBack` unless periodic backup is enabled — its absence is not evidence of tampering.

**Tools** (confirm hive format/version support before relying on output)

| Tool | Type | Note |
|---|---|---|
| Registry Editor (`regedit`) | GUI | Live session only |
| Registry Explorer | GUI | Loads hive files; built-in bookmarks for interesting keys |
| RegRipper | GUI + plugins | Plugin output highlights notable values |
| Windows Registry Recovery | GUI | Carves/recover from loaded hive |

**Deleted elements:** deleted hive cells may persist until their space is reused, but recovery depends on hive state and parser — treat recovered keys as evidence requiring validation, not as guaranteed records.

**Last write time:** keys carry a last-write timestamp; Windows exposes it for the key **or any of its value entries** — a value does not have its own independent modification timestamp.

## SAM / Local Accounts

**When to use:** Enumerating local users/groups and logon policy fields.

**Preconditions:** Offline hash extraction requires the **SYSTEM** hive alongside SAM to recover boot-key material.

**Actions**
1. Acquire `SAM` and `SYSTEM` from `%WINDIR%\System32\Config`.
2. Read `SAM\Domains\Account\Users` for account identifiers and logon/policy fields.
3. Derive the boot key from SYSTEM (`BootKey`/`LSA` secrets), then extract hashes with a SAM/credential parser.

## Execution Artifacts — RecentApps

**When to use:** Per-application last-used time and launch count on legacy Windows 10.

**Preconditions:** Artifact was **removed from later releases** — validate the target build before relying on it.

**Path:** `NTUSER.DAT\Software\Microsoft\Windows\CurrentVersion\Search\RecentApps` (per-application subkeys; fields include last-used time and launch count).

## Execution Artifacts — BAM (Background Activity Moderator)

**When to use:** Tracking executable paths and execution-time data per user SID.

**Preconditions:** BAM must exist on the build; corroborate with other artifacts.

**Paths**
- `SYSTEM\CurrentControlSet\Services\bam\UserSettings\{SID}`
- Newer: `SYSTEM\CurrentControlSet\Services\bam\State\UserSettings\{SID}`

Values are keyed by SID and hold tracked executable paths plus FILETIME-like execution data.

## Execution Artifacts — Prefetch

**When to use:** Showing an executable was launched.

**Preconditions:** Prefetch must be enabled. Format, retention, and file-count limits vary by build — Microsoft documents retention of the last **8 execution times** and up to **1024 files** on Windows 8+. Filenames use `{program_name}-{hash}.pf`, hash derived from execution context (path, arguments). Windows 10+ may compress the file.

**Path:** `C:\Windows\Prefetch\*.pf`

**Actions**
1. Copy the `.pf` files out.
2. Parse with PECmd (supports directory parsing, CSV/HTML output, and Windows 10 decompression).

```cmd
.\PECmd.exe -d C:\Users\student\Desktop\Prefetch --html "C:\Users\student\Desktop\out_folder"
```

3. Presence indicates the program ran, but not *who* ran it — corroborate with BAM, RecentApps, or Jump Lists.

## Execution Artifacts — Superfetch / SysMain

**When to use:** Recovering application usage counts, accessed files/volumes, and time ranges.

**Preconditions:** Only present on builds that generate Superfetch databases; format is version-dependent. Not an exact execution log.

**Path:** `C:\Windows\Prefetch\Ag*.db`

**Actions**
1. Copy the `Ag*.db` files.
2. Parse with a Superfetch parser (e.g. CrowdResponse — verify current availability and supported output first).

## Execution Artifacts — SRUM

**When to use:** Network and process activity per user over time.

**Preconditions:** Windows 8+. Collection cadence and retention are implementation-dependent — do not assume each record equals a 60-minute execution interval.

**Path:** `C:\Windows\System32\sru\SRUDB.dat` (ESE)

**Fields available:** AppID and Path, User/SID, Sent Bytes, Received Bytes, Network Interface, Connection duration, Process duration.

```cmd
.\srum_dump.exe -i C:\Users\student\Desktop\SRUDB.dat -o C:\Users\student\Desktop\srum --NO_CONFIRM
```

## Execution Artifacts — AppCompatCache (ShimCache)

**When to use:** Building a file-execution inventory.

**Preconditions:** Hive path, record format, capacity, and fields vary per release. On modern Windows, ShimCache alone **cannot** prove a user executed a file.

**Actions**
1. Export the relevant SYSTEM hive.
2. Parse with AppCompatCacheParser.
3. Corroborate every entry with Prefetch/BAM/Jump List.

## Execution Artifacts — Amcache

**When to use:** Inventorying applications and files observed by Windows, including standalone binaries.

**Path:** `C:\Windows\AppCompat\Programs\Amcache.hve`

**Actions**
1. Copy the hive.
2. Parse with AmcacheParser; use the CSV output.

```cmd
AmcacheParser.exe -f C:\Users\genericUser\Desktop\Amcache.hve --csv C:\Users\genericUser\Desktop\outputFolder
```

3. Review `Amcache_Unassociated` file entries — these cover files not associated with a recognized program. Presence is inventory evidence, not proof of execution.

## Execution Artifacts — RecentFileCache

**When to use:** Windows 7 only.

**Path:** `C:\Windows\AppCompat\Programs\RecentFileCache.bcf`

**Actions**
1. Copy the `.bcf`.
2. Parse with RecentFileCacheParser.

## Execution Artifacts — Scheduled Tasks, Services, Windows Store

**When to use:** Establishing persistence mechanisms and installed software.

| Artifact | Path / key | Notes |
|---|---|---|
| Modern tasks | `C:\Windows\System32\Tasks` | Parse format matching the OS |
| Legacy tasks | `C:\Windows\Tasks\*.job` | Legacy format |
| Services/drivers | `SYSTEM\CurrentControlSet\Services` | In the SYSTEM hive; for offline images use the matching control set |
| Store app repo | `\ProgramData\Microsoft\Windows\AppRepository\` (incl. `StateRepository-Machine.srd`) | Schema/paths vary per release |
| AppX registrations | `HKLM\Software\Microsoft\Windows\CurrentVersion\Appx\AppxAllUserStore\Applications\` | Version-specific `Deprovisioned` subkey for removed provisioned apps |

**Actions**
1. Read each task XML/`job` definition for the action, principal, and trigger.
2. Enumerate service keys for binary path and start type.
3. Extract app IDs, package numbers, and display names from the Store repository; gaps in identifiers are not proof of uninstall — corroborate with package and registry state.

## Windows Event Logs

**When to use:** Primary source for authentication, privilege, power, log-clearing, and USB activity.

**Preconditions / format**
- Pre-Vista: legacy binary format under `C:\Windows\System32\config`
- Vista+: Windows Event Log format under `C:\Windows\System32\winevt\Logs`, `.evtx` with XML-rendered data
- Retention config: `HKLM\SYSTEM\CurrentControlSet\services\EventLog\{Application|System|Security}` (file path + retention settings)

**Actions**
1. Copy `.evtx` files; the Security channel is `C:\Windows\System32\winevt\Logs\Security.evtx`.
2. Parse with Event Log Explorer or Evtx Explorer / EvtxECmd; on a live host use `Get-WinEvent`.
3. Interpret `TimeCreated` against the event schema and the host's time zone/NTP context.

### Authentication and privilege events

| ID | Meaning |
|---|---|
| 4624 | Successful logon |
| 4625 | Failed logon |
| 4634 | Logon session terminated |
| 4647 | User-initiated logoff |
| 4672 | Special privileges assigned to new logon (normal for admin/system accounts — not proof of malice) |

### Logon types (4624/4625/4634/4647)

| Type | Meaning |
|---|---|
| 2 | Interactive |
| 3 | Network (shared resource) |
| 4 | Batch |
| 5 | Service |
| 7 | Unlock |
| 8 | NetworkCleartext — cleartext credentials to the auth package |
| 9 | NewCredentials — alternate creds for outbound |
| 10 | RemoteInteractive (RDP/Terminal Services) |
| 11 | CachedInteractive — cached domain creds |
| 12 | CachedRemoteInteractive |
| 13 | CachedUnlock |

### 4625 status / substatus codes

| Code | Meaning |
|---|---|
| 0xC0000064 | No such user |
| 0xC000006A | Correct username, wrong password |
| 0xC0000234 | Account locked out |
| 0xC0000072 | Account disabled |
| 0xC000006F | Logon outside allowed hours |
| 0xC0000070 | Workstation restriction violation |
| 0xC0000193 | Account expired |
| 0xC0000071 | Password expired |
| 0xC0000133 | Client/server clock skew too large |
| 0xC0000224 | Must change password |
| 0xC0000225 | STATUS_NOT_FOUND (not itself a bug or attack indicator) |
| 0xC000015B | Requested logon type not granted to the account |

### Time, power, and log-clearing events

| ID | Meaning | Caveat |
|---|---|---|
| 4616 | System time changed | Correlate with time-service routine corrections before calling it tampering |
| 12 / 13 | OS start / shutdown | — |
| 1074 | Planned shutdown or restart | Records initiating process/user |
| 6005 / 6006 | Event Log service started / stopped | **Not** proof of OS startup/shutdown |
| 6008 | Unexpected shutdown | — |
| 6009 | Windows version at boot | — |
| 1102 | Security audit log cleared | Investigate actor and surrounding events; not proof of intent alone |

### USB-related event IDs

| ID | Provider context |
|---|---|
| 20001 / 20003 | UserPnp device-installation events |
| 10000 / 10100 | DriverFrameworks-UserMode |
| 112 | DeviceSetupManager/Admin |

Provider, channel, and semantics vary by Windows version — inspect the provider name and event payload before assigning meaning.

### Recovering overwritten events

1. Event logs are commonly circular; overwritten records may be unrecoverable.
2. Preserve a forensic image or working copy before interacting with a live system.
3. Use a validated parser or carver (e.g. Bulk_extractor) **only after** confirming the tool version supports the target `.evtx` data.
4. Never unplug a running system solely to attempt event recovery.

### Attack triage patterns

| Pattern | Method |
|---|---|
| Brute force | Correlate repeated 4625 with a later 4624; examine logon type, status/substatus, source address, account. Indicator for investigation, not proof |
| Time tampering | 4616 → compare against time-service and host evidence before reconstructing the timeline |
| USB tracking | Correlate 20001/20003, 10000/10100, 112 with setupapi.dev.log and registry Enum\USB records |
| Power analysis | 12/13/1074/6008/6009 for OS lifecycle; 6005/6006 only for Event Log service |
| Log clearing | 1102 → identify the responsible account and process from surrounding events |
