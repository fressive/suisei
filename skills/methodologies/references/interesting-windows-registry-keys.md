# Windows Registry Key Field Playbook

Registry hives answer who, when, and from where after an intrusion. The pivots below are the ones that survive triage.

## Hive Acquisition and Mounting

**When to use:** Always, before any key query. Every technique below reads from a mounted hive.

**Preconditions:**
- Offline: SYSTEM, SOFTWARE, NTUSER.DAT, and UsrClass.dat copied from the target image. `UsrClass.dat` lives in `C:\Users\<user>\AppData\Local\Microsoft\Windows\`.
- `reg.exe` load requires local Administrator, and the hive file must not be the one in use (copy it first).
- Never mount a hive with write access on evidence media.

**Actions:**
1. Copy hives to a working directory, read-only preserved.
2. Mount SYSTEM under a free mount point.

```bash
reg load HKLM\HIV_SYSTEM C:\work\SYSTEM
reg load HKLM\HIV_SOFTWARE C:\work\SOFTWARE
reg load HKU\HIV_NTUSER C:\work\NTUSER.DAT
reg load HKU\HIV_USRCLASS C:\work\UsrClass.dat
```

3. Unload when done.

```bash
reg unload HKLM\HIV_SYSTEM
reg unload HKLM\HIV_SOFTWARE
reg unload HKU\HIV_NTUSER
reg unload HKU\HIV_USRCLASS
```

4. If hives must stay remote, export per-key instead of mounting.

```bash
reg save HKLM\SYSTEM C:\work\SYSTEM.hiv
reg save HKLM\SOFTWARE C:\work\SOFTWARE.hiv
```

5. On a live host, query in place and skip loading (SYSTEM/SOFTWARE are already under HKLM; user hives under HKU).

```bash
reg query HKLM\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName
reg query "HKEY_USERS\<SID>\Software\Microsoft\Windows\CurrentVersion\Explorer\RunMRU"
```

6. Bulk string extraction for grep-style triage.

```bash
reg query HKLM\SYSTEM /s > system_dump.txt
reg query HKU\HIV_NTUSER /s > ntuser_dump.txt
```

## ControlSet Resolution

**When to use:** Any offline query that touches `CurrentControlSet`. A hardcoded `ControlSet001` is wrong whenever the active set differs.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Read the `Select` key and note `Current`, `Default`, `LastKnownGood`.
2. Substitute the resolved value for `CurrentControlSet` in every subsequent path.

```bash
reg query HKLM\HIV_SYSTEM\Select
```

```powershell
Get-ItemProperty 'HKLM:\HIV_SYSTEM\Select' | Select-Object Current, Default, LastKnownGood
```

3. Cross-check against the `ControlSet00x` whose `Control\Windows` shutdown time is most recent when timestamps are available.
4. For `LastKnownGood` pivots (rollback of a tampered service config), query that control set explicitly as well as `Current`.

| Key | Meaning |
| --- | --- |
| `Current` | Control set in use now |
| `Default` | Control set used at image creation/first boot |
| `LastKnownGood` | Control set from last successful boot |

## OS Build, Install Time, and Registered Owner

**When to use:** Baseline system identity — confirms build, exposes unauthorized installs and owner spoofing, dates first compromise.

**Preconditions:** SOFTWARE hive mounted.

**Actions:**
1. Query the CurrentVersion key.
2. Record `ProductName`, `CurrentBuild`/`CurrentBuildNumber`, `CurrentVersion`, `InstallDate`, `RegisteredOwner`, `EditionID`, `InstallationType`.
3. Convert `InstallDate` from the FILETIME/epoch value to a date.

```bash
reg query HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion
```

```powershell
$p = Get-ItemProperty 'HKLM:\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$p | Select-Object ProductName, CurrentBuildNumber, EditionID, RegisteredOwner, InstallDate
[DateTimeOffset]::FromUnixTimeSeconds($p.InstallDate).DateTime
```

4. Flag mismatches: an `InstallDate` far older than the earliest artifact you found, a `RegisteredOwner` blank or unusual, or a `ProductName` that disagrees with the actual build number (a common sign of a downgraded or edited install).
5. Check for uninstall/cleanup noise: `...\CurrentVersion\Uninstall` subkeys reveal software installed on the system.

## Hostname

**When to use:** Every case. Pivot the hostname to DHCP logs, firewall logs, VPN records, and jump-host inventory.

**Preconditions:** SYSTEM hive mounted, control set resolved.

**Actions:**
1. Query the ComputerName key.
2. Record `ComputerName` and `Hostname`.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName
```

```powershell
Get-ItemProperty 'HKLM:\HIV_SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName' |
  Select-Object ComputerName, Hostname
```

3. Check `ComputerName\ActiveComputerName` for the currently active name when rename history matters.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Control\ComputerName\ActiveComputerName
```

## Time Zone and Last-Access Tracking

**When to use:** Before comparing registry timestamps against file times and log entries; also to explain gaps in last-access evidence.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Query `TimeZoneInformation` for `TimeZoneKeyName`, `StandardName`, `DaylightName`, `Bias`, `DynamicDaylightTimeDisabled`.
2. Query `FileSystem` for `NtfsDisableLastAccessUpdate`.
3. Interpret: `NtfsDisableLastAccessUpdate = 1` means NTFS last-access updates are disabled, so missing last-access timestamps are expected and not evidence of tampering.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Control\TimeZoneInformation
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Control\FileSystem /v NtfsDisableLastAccessUpdate
```

4. On a live host, restore last-access tracking for the investigation window.

```bash
fsutil behavior set disablelastaccess 0
```

5. Re-enable after collection.

```bash
fsutil behavior set disablelastaccess 1
```

## Shutdown and Reboot Times

**When to use:** Establish the timeline floor — the last clean shutdown bounds when artifacts could have been written.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Query `Control\Windows` for `ShutdownTime` (binary SYSTEMTIME) and `ShutdownCount`.
2. Query `Control\Watchdog\Display` for `LastShutdownTime`/`ShutdownCount` on older builds.
3. Decode the binary shutdown time.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Control\Windows /v ShutdownTime
```

```powershell
$b = (Get-ItemProperty 'HKLM:\HIV_SYSTEM\CurrentControlSet\Control\Windows').ShutdownTime
[datetime]::FromFileTime([BitConverter]::ToInt64($b,0))
```

4. A `ShutdownTime` predating a known compromise means the system was power-cycled without a clean shutdown, or the clock was rolled back.

## IP, DHCP, and DNS Configuration

**When to use:** To attribute activity to a subnet, identify a hostile DHCP server, or confirm the DNS suffix used for domain-joined hosts.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Enumerate every interface GUID.
2. Query each `Services\Tcpip\Parameters\Interfaces\{GUID}` key for `DhcpIPAddress`, `DhcpServer`, `DhcpSubnetMask`, `DhcpDefaultGateway`, `DhcpNameServer`, `IPAddress`, `SubnetMask`, `DefaultGateway`, `NameServer`, `DhcpIPAddress` history.
3. Extract interface GUIDs programmatically.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces
```

```powershell
Get-ChildItem 'HKLM:\HIV_SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces' |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{ GUID=$_.PSChildName; IP=$p.IPAddress; GW=$p.DefaultGateway; DHCP=$p.DhcpIPAddress; DNS=$p.NameServer }
  }
```

4. Collect DHCP lease and option data for the same clients from the DHCP server; the registry copy only holds the last lease.
5. Note the DNS suffix and per-interface DNS servers — a corporate DNS client name appearing in a hostile account's records is a strong pivot.

## Network Profile History

**When to use:** Prove a host joined a known network (café, hotel, hostile WLAN) and place the compromise in a geographic/physical context.

**Preconditions:** SOFTWARE hive mounted.

**Actions:**
1. List `NetworkList\Profiles\{GUID}` for profile names, managed status, and connection times.
2. List `NetworkList\Signatures\Managed\{GUID}` and `...\Unmanaged\{GUID}` for gateway MAC, DNS suffix, and profile correlation.
3. Extract `ProfileName`, `Description`, `Managed` (0 = unmanaged), `DateCreated`/`DateLastConnected`/`DateLastDisconnected` (FILETIME).

```bash
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Profiles" /s
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Signatures" /s
```

```powershell
Get-ChildItem 'HKLM:\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Profiles' |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{
      GUID     = $_.PSChildName
      Name     = $p.ProfileName
      Managed  = $p.Managed
      Created  = if ($p.DateCreated) {[DateTime]::FromFileTime([BitConverter]::ToInt64($p.DateCreated,0))}
      LastConn = if ($p.DateLastConnected) {[DateTime]::FromFileTime([BitConverter]::ToInt64($p.DateLastConnected,0))}
    }
  } | Format-Table -AutoSize
```

4. Cross-reference gateway MAC addresses against wireless-controller and switch MAC tables.

## Local Shared Folders

**When to use:** Detect attacker-created shares used for staging, exfiltration, or lateral movement.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Query `Services\LanmanServer\Shares` for each share name and its `Path`, `Type`, `Remark`, `Perm`.
2. Flag shares pointing outside standard paths (`C:\Users\Public`, `C:\Windows\Temp`, removable drives).

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Services\LanmanServer\Shares /s
```

```powershell
Get-ChildItem 'HKLM:\HIV_SYSTEM\CurrentControlSet\Services\LanmanServer\Shares' |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{ Share=$_.PSChildName; Path=$p.Path; Type=$p.Type; Remark=$p.Remark }
  }
```

3. `Type = 0` is a disk share; non-zero types are special shares (print/IPC/admin).

## Outbound RDP Client History

**When to use:** Attribute a login to a specific operator workstation. RDP client artifacts on the *target* reveal where the attacker connected from.

**Preconditions:** NTUSER.DAT mounted.

**Actions:**
1. Read the `Default` key's `MRU0`–`MRU9` values for the outbound RDP host list.
2. Enumerate `Servers\` subkeys; read `UsernameHint` and the key's `LastWrite` time.
3. Export the list for correlation with jump-host inventory.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Terminal Server Client\Default"
reg query "HKU\HIV_NTUSER\Software\Microsoft\Terminal Server Client\Servers" /s
```

```powershell
Get-ChildItem 'HKU:\HIV_NTUSER\Software\Microsoft\Terminal Server Client\Servers' |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{ Host=$_.PSChildName; UserHint=$p.UsernameHint; LastWrite=$_.LastWriteTime }
  } | Sort-Object LastWrite
```

4. Also check the server-side artifacts on the *suspected source* host: `HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp` (`UserAuthentication`) and the event log `Microsoft-Windows-TerminalServices-LocalSessionManager/Operational` (event 21/24/25).

## Mapped Drives and UNC Access

**When to use:** Show which shares a user browsed or mapped, including lateral movement paths.

**Preconditions:** NTUSER.DAT mounted.

**Actions:**
1. List `Explorer\MountPoints2` subkeys.
2. Read each subkey's `Volume`/`Network`/`Folder` values (the path is embedded in the binary data; `Network` holds the UNC path).

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\MountPoints2" /s
```

```powershell
Get-ChildItem 'HKU:\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\MountPoints2' |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{ Key=$_.PSChildName; Network=$p.Network; Folder=$p.Folder; LastWrite=$_.LastWriteTime }
  }
```

3. Removable-media mount points appear here too — pair them with the USB inventory section.
4. Corroborate with `HKCU\Network` (legacy `\\server\share` mappings) and `DosDevices\<drive>` for the current letter assignments.

## Auto-Start and Scheduled Task Persistence

**When to use:** Confirm persistence mechanism and identify the dropped binary path.

**Preconditions:** NTUSER.DAT and SOFTWARE hives mounted; SYSTEM hive for BAM/DAM.

**Actions:**
1. Query all four Run/RunOnce keys in one pass.
2. Query `Schedule\TaskCache\Tree` and `Schedule\TaskCache\Tasks\{GUID}` for task XML metadata, author, and action paths.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Run"
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\RunOnce"
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows\CurrentVersion\Run"
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce"
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree" /s
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tasks" /s
```

```powershell
Get-ChildItem 'HKLM:\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree' |
  ForEach-Object { Get-ChildItem $_.PSPath } |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{ Task=$_.PSChildName; SD=$p.SD; Id=$p.Id; Author=$p.Author }
  } | Where-Object { -not $_.SD }
```

3. Apply the Tarrask test: a task present in `TaskCache\Tasks\{GUID}` with no matching `SD` value in `TaskCache\Tree` indicates hidden-task tampering.
4. Confirm on disk against `C:\Windows\System32\Tasks\` — a task XML present there but hidden in the registry tree (or vice versa) confirms tampering.

```bash
dir C:\Windows\System32\Tasks /s /b
```

5. Also enumerate the full task inventory on a live host for action paths and triggers.

```powershell
Get-ScheduledTask | Select-Object TaskPath, TaskName, State, Author |
  Format-Table -AutoSize
```

6. Extract the action command from each task definition.

```powershell
Get-ScheduledTask | ForEach-Object {
  $i = $_
  $i.Actions | ForEach-Object { [PSCustomObject]@{ Task=$i.TaskName; Execute=$_.Execute; Arguments=$_.Arguments } }
} | Where-Object { $_.Execute }
```

## Explorer Searches, Typed Paths, and Run MRU

**When to use:** Recover operator intent — searched filenames, typed paths, and Run-box commands. Useful for building the intrusion narrative and finding targets that were never executed.

**Preconditions:** NTUSER.DAT mounted.

**Actions:**
1. Query the four Explorer history keys.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\WordWheelQuery"
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\TypedPaths"
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\RunMRU"
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\RecentDocs"
```

```powershell
Get-ItemProperty 'HKU:\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\RunMRU' |
  Select-Object -ExcludeProperty PS*
```

2. Reconstruct the Run-box order from `MRUList` (the value names in execution order), then decode each value's binary data (UTF-16LE plus trailing nulls) to get the command.
3. Interpret the artifact set:

| Key | Content |
| --- | --- |
| `WordWheelQuery` | Explorer search terms typed in the search box |
| `TypedPaths` | Paths typed into the Explorer address bar |
| `RunMRU` | Last 26 Win+R commands, order in `MRUList` |
| `RecentDocs` | Recently opened documents/folders |

4. Read `ComDlg32\OpenSavePidlMRU` and `ComDlg32\LastVisitedPidlMRU` for file open/save dialog history.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\OpenSavePidlMRU" /s
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\LastVisitedPidlMRU" /s
```

5. Read `Software\Microsoft\Office\*\UserMRU\*\FileMRU` for Office recent files.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Office" /s /f FileMRU
```

## UserAssist Execution History

**When to use:** Prove GUI-launched execution by a specific user, including `.lnk` and script execution.

**Preconditions:** NTUSER.DAT mounted.

**Actions:**
1. Enumerate `Explorer\UserAssist\{GUID}\Count` subkeys.
2. Decode each value name with ROT13 to recover the executable path.
3. Parse the binary data: run count (DWORD at offset 4) and last-run FILETIME (offset 60) for the standard layout.
4. Compare the same GUID path in `NTUSER.DAT` and `UsrClass.dat` — mismatched sets indicate the hive was modified or the profile was recreated.

```bash
reg query "HKU\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\UserAssist" /s
```

```powershell
$rot = { param($s) -join ($s.ToCharArray() | ForEach-Object {
  $c = [int]$_
  if ($c -ge 65 -and $c -le 90) { [char](90 - ($c - 65) + 65) }
  elseif ($c -ge 97 -and $c -le 122) { [char](122 - ($c - 97) + 97) }
  else { $_ } }) }
Get-ChildItem 'HKU:\HIV_NTUSER\Software\Microsoft\Windows\CurrentVersion\Explorer\UserAssist' |
  Get-ChildItem |
  Where-Object { $_.PSChildName -eq 'Count' } |
  ForEach-Object {
    $key = $_
    Get-ItemProperty $key.PSPath |
      Select-Object -ExcludeProperty PS* -Property * |
      ForEach-Object {
        $n = $_.PSObject.Properties.Name
        $d = $_.Value
        if ($d -is [byte[]] -and $d.Length -ge 68) {
          [PSCustomObject]@{
            Path = & $rot $n
            Count = [BitConverter]::ToUInt32($d,4)
            LastRun = [DateTime]::FromFileTime([BitConverter]::ToInt64($d,60))
          }
        }
      }
  } | Sort-Object LastRun -Descending | Format-Table -AutoSize
```

5. Weight the evidence: UserAssist records Explorer-launched items only. It misses command-line, service, and scheduled-task execution, and on Windows 10+ an entry does not prove the process ran to completion.

## BAM / DAM Execution Tracking

**When to use:** Attribute execution to a user SID on Windows 10/11, including binaries run outside Explorer, and pin down last-execution time.

**Preconditions:** SYSTEM hive mounted; target SID known.

**Actions:**
1. Query `Services\bam\State\UserSettings\{SID}` and `Services\dam\State\UserSettings\{SID}`.
2. Value names are full executable paths; binary data holds the last-execution FILETIME.

```bash
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Services\bam\State\UserSettings
reg query HKLM\HIV_SYSTEM\CurrentControlSet\Services\dam\State\UserSettings /s
```

```powershell
Get-ChildItem 'HKLM:\HIV_SYSTEM\CurrentControlSet\Services\bam\State\UserSettings' |
  ForEach-Object {
    $sid = $_.PSChildName
    (Get-ItemProperty $_.PSPath).PSObject.Properties |
      Where-Object { $_.Name -notlike 'PS*' -and $_.Value -is [byte[]] } |
      ForEach-Object {
        [PSCustomObject]@{
          SID     = $sid
          Path    = $_.Name
          LastRun = [DateTime]::FromFileTime([BitConverter]::ToInt64($_.Value,0))
        }
      }
  } | Sort-Object LastRun -Descending | Format-Table -AutoSize
```

3. Limitations to state in the report: BAM/DAM age out quickly (roughly weeks on many builds), network-share and removable-media executions are recorded less reliably, and entries can be cleared by deleting the value.
4. Map SIDs to usernames with `wmic useraccount get sid,name` or `Get-LocalUser | Select Name,SID`.

```bash
wmic useraccount get sid,name
```

## Shellbags

**When to use:** Prove folder existence and browsing even after deletion, including UNC paths and removable media.

**Preconditions:** NTUSER.DAT and UsrClass.dat mounted.

**Actions:**
1. Parse both locations with a dedicated tool.

```bash
python -m ShellBags .\UsrClass.dat .\output --tabs all --no-guid-map
```

```bash
SBECmd.exe /r UsrClass.dat
```

2. Prefer `NTUSER.DAT\Software\Microsoft\Windows\Shell\BagMRU` for UNC and network browsing; prefer `UsrClass.dat\Local Settings\Software\Microsoft\Windows\Shell\BagMRU` for local and removable-folder history on Vista+.
3. Read the parser output for entry paths, modification times, and shell item properties.
4. Treat each hit as supporting evidence: a shellbag proves the Explorer shell processed the path, not that a file was opened. Corroborate with LNK files, Jump Lists, timestamps, or volume mappings.
5. Note that Explorer-like archive access also leaves shellbag traces.

## USB Device Inventory

**When to use:** Attribute an intrusion to physical media introduction and identify the device that brought in the initial payload.

**Preconditions:** SYSTEM hive mounted.

**Actions:**
1. Enumerate mass-storage devices and full USB inventory.

```bash
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USBSTOR" /s
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USB" /s
```

2. Extract vendor/product/revision/serial per USBSTOR device instance and note the `Enum` instance numbering (a `&` suffix means a second insertion of the same device).

```bash
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USBSTOR" /s /v "FriendlyName"
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USBSTOR" /s /v "DeviceDesc"
```

3. On recent Windows 10/11 builds, read the per-device lifecycle timestamps from the device properties key `Properties\{83da6326-97a6-4088-9453-a1923f573b29}` (install, first install, last arrival, last removal).

```bash
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USB\VID_*\PID_*" /s
```

```powershell
Get-ChildItem 'HKLM:\HIV_SYSTEM\CurrentControlSet\Enum\USB' -Recurse |
  Where-Object { $_.PSChildName -eq '{83da6326-97a6-4088-9453-a1923f573b29}' } |
  ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    [PSCustomObject]@{
      Device  = $_.Parent.PSParentPath
      Install = $p.'{83da6326-97a6-4088-9453-a1923f573b29}(InstallDate)'
      First   = $p.'{83da6326-97a6-4088-9453-a1923f573b29}(FirstInstallDate)'
      Arrival = $p.'{83da6326-97a6-4088-9453-a1923f573b29}(LastArrivalDate)'
      Removal = $p.'{83da6326-97a6-4088-9453-a1923f573b29}(LastRemovalDate)'
    }
  } | Format-List
```

4. Enumerate all USBSTOR serial numbers for a blocklist/watchlist check against known hostile media.

```bash
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\USBSTOR" /s /v "SerialNumber"
```

5. Cover non-USBSTOR devices: MTP/PTP phones and tablets appear under `Enum\SWD\WPDBUSENUM` and `SOFTWARE\Microsoft\Windows Portable Devices\Devices`.

```bash
reg query "HKLM\HIV_SYSTEM\CurrentControlSet\Enum\SWD\WPDBUSENUM" /s
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows Portable Devices\Devices" /s
```

## Volume and Drive-Letter Mapping

**When to use:** Link a USB device instance to the file system paths it was mounted at, and recover historical volume serials.

**Preconditions:** SYSTEM and SOFTWARE hives mounted.

**Actions:**
1. Query `MountedDevices` for drive-letter and volume-GUID mappings.

```bash
reg query HKLM\HIV_SYSTEM\MountedDevices
```

2. Read `SOFTWARE\Microsoft\Windows NT\CurrentVersion\EMDMgmt` for volume serial numbers and prior media metadata.

```bash
reg query "HKLM\HIV_SOFTWARE\Microsoft\Windows NT\CurrentVersion\EMDMgmt"
```

3. Understand the constraint: only the last mapping for a given drive letter survives, so a historical mount point may no longer appear here. Use `MountPoints2` and shellbags for the per-user history.
4. Pivot device and volume identifiers into per-user artifacts — shellbags, LNK files, Jump Lists, `RecentDocs`, `MountPoints2` — to attribute a device to a specific account.

## Cross-Artifact Timeline

**When to use:** End of collection. Establishes the single best sequence of attacker actions and exposes inconsistencies.

**Preconditions:** All hives mounted; NTFS timestamps collected.

**Actions:**
1. Build a flat CSV of events: timestamp, source artifact, actor SID/username, host, detail.
2. Sort ascending and identify the first persistence mechanism, the first execution record for the dropped binary, and the first network artifact (RDP MRU, USB arrival, network profile connect).
3. Compare UserAssist and BAM/DAM entries for the same binary — mismatched counts or times suggest tampering or a second execution path.
4. Check clock integrity: compare registry-derived times against the `TimeZoneInformation` bias and against an external time source (DC logon events, NTP logs). A backward jump in the timeline indicates clock tampering.
5. Report each conclusion with the artifact that supports it and the artifacts that contradict it; registry-only findings should be stated as "supported by" rather than "proven".
