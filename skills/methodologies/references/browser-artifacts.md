# Browser Artifacts — Field Playbook

Scope: on-disk browser artifacts for triage of user activity, download history, stored credentials, and cache residue. All paths are per-user; assume access to the user profile or a mounted forensic image. Adjust `$PROFILE_ROOT`/`$CHROME_ROOT` per target OS.

## Artifact map by browser

| Browser | Root (Linux / Windows / macOS) | Key stores |
|---|---|---|
| Firefox | `~/.mozilla/firefox/` · `%APPDATA%\Mozilla\Firefox\Profiles\` · `/Users/$USER/Library/Application Support/Firefox/Profiles/` | `places.sqlite`, `cookies.sqlite`, `formhistory.sqlite`, `logins.json`, `key4.db` |
| Chrome/Chromium | `~/.config/google-chrome/` · `C:\Users\XXX\AppData\Local\Google\Chrome\User Data\` · `/Users/$USER/Library/Application Support/Google/Chrome/` | `Default/History`, `Default/Login Data`, `Default/Cookies`, `Default/Web Data`, `Local Extension Settings/<id>/` |
| Edge (legacy) | `C:\Users\XX\AppData\Local\Packages\Microsoft.MicrosoftEdge_XXX\AC` | `WebCacheV01.dat`, `spartan.edb` |
| Safari | `/Users/$User/Library/Safari` | `History.db`, `Downloads.plist`, `Bookmarks.plist` |
| Opera | `~/Library/Application Support/com.operasoftware.Opera` | `Preferences`, Chrome-format history |
| IE11 | `%LOCALAPPDATA%\Microsoft\Windows\{WebCache,History,IEDownloadHistory}` | `WebCacheVX.data`, `V01.log`, `Cookies` |

## Firefox profile enumeration

When to use: first step on any Firefox target; profiles are directories named in `profiles.ini`, and a missing directory means the profile was deleted.

1. List the parent directory and read `profiles.ini` (Path key = profile dir name, relative to the `profiles.ini` folder):

```bash
ls -la ~/.mozilla/firefox/
cat ~/.mozilla/firefox/profiles.ini
```

2. Set the profile directory, e.g. `PROF=~/.mozilla/firefox/xxxxxxxx.default-release`.
3. Inventory artifacts:

```bash
ls -la "$PROF"
ls -la "$PROF/extensions" "$PROF/extensions.json" "$PROF/addons.json"
ls -la "$PROF/bookmarkbackups"
ls -la "$PROF/cache2/entries" "$PROF/startupCache" 2>/dev/null
```

4. Anti-phishing posture — grep `browser.safebrowsing` in `prefs.js`:

```bash
grep -i 'browser.safebrowsing' "$PROF/prefs.js"
```

5. Profile-level signal mapping (table):

| File | Contains |
|---|---|
| `places.sqlite` | history, bookmarks, downloads (moz_places, moz_bookmarks, moz_annos, moz_items) |
| `formhistory.sqlite` | form/autofill history |
| `cookies.sqlite` | cookie storage |
| `logins.json` | encrypted username/password pairs |
| `key4.db` / `key3.db` | master key material for the above |
| `persdict.dat` | user dictionary words |
| `handlers.json` | registered protocol handlers |
| `favicons.sqlite`, `thumbnails/` | visited-site imagery |
| `extensions.sqlite`, `addons.json` | installed add-ons |

## Firefox history, bookmarks, downloads via SQLite

When to use: build a timeline of visited hosts and recovered files without launching Firefox.

1. Work on a copy (the DB is locked/updated while the browser runs):

```bash
cp "$PROF/places.sqlite" ./places_copy.sqlite
```

2. Most-visited / recent URLs:

```bash
sqlite3 ./places_copy.sqlite "SELECT datetime(last_visit_date/1000000,'unixepoch') AS t, url, title FROM moz_places ORDER BY last_visit_date DESC LIMIT 200;"
```

3. Host frequency (triage for malware/exfil destinations):

```bash
sqlite3 ./places_copy.sqlite "SELECT url FROM moz_places;" | sed -E 's#^[a-z]+://##; s#/.*##' | sort | uniq -c | sort -rn | head -50
```

4. Bookmarks:

```bash
sqlite3 ./places_copy.sqlite "SELECT b.title, p.url FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1;"
```

5. Download history (moz_items joined to places):

```bash
sqlite3 ./places_copy.sqlite "SELECT datetime(moz_annos.dateAdded/1000000,'unixepoch'), p.url, moz_annos.name FROM moz_annos JOIN moz_items i ON i.id = moz_annos.itemId JOIN moz_places p ON p.id = i.placeId WHERE moz_annos.name = 'downloads/destinationFileURI';"
```

6. Form/autofill data:

```bash
sqlite3 "$PROF/formhistory.sqlite" ".tables"
sqlite3 "$PROF/formhistory.sqlite" "SELECT fieldname, value FROM moz_formhistory;"
```

7. Deleted-row recovery (see *SQLite deleted-record recovery* section) if the timeline looks truncated.

## Firefox saved-login decryption

When to use: after obtaining the profile's `logins.json` + `key4.db` and a candidate Primary Password. Preconditions: the Primary Password is **not** in the profile — it must be supplied or recovered separately. Decryption yields NSS credentials only; success does not prove the account is still valid, and Unix `root` acceptance via a web-stored credential must be proven separately (the credential must also pass PAM/SSH).

1. Copy `logins.json` and `key4.db` out of the profile:

```bash
cp "$PROF/logins.json" "$PROF/key4.db" ./ && ls -la logins.json key4.db
```

2. Use `firefox_decrypt` to review logins interactively, or to test a candidate wordlist against the Primary Password. The script below pipes each candidate into `firefox_decrypt.py` and prints the decrypted set (filter on the `chrome:` hostname marker):

```bash
#!/bin/bash

#./brute.sh top-passwords.txt 2>/dev/null | grep -A2 -B2 "chrome:"
passfile=$1
while read pass; do
echo "Trying $pass"
echo "$pass" | python firefox_decrypt.py
done
```

3. Verify the recovered credential against the live service; never assume validity from decryption alone.
4. Report: hostname, username, and whether the credential authenticated — avoid exporting bulk secrets.

## Chrome/Chromium profile enumeration

When to use: Chrome target; profile data lives under `Default/` or `ChromeDefaultData/`. Electron desktop apps (Discord, Slack, etc.) use the same Chromium Simple Cache layout.

1. Locate profiles and their `Preferences` files:

```bash
ls -la ~/.config/google-chrome/
ls -la ~/.config/google-chrome/*/Preferences ~/.config/google-chrome/Default/Preferences 2>/dev/null
```

2. Inventory the profile:

```bash
ls -la ~/.config/google-chrome/Default/ | head -60
ls -la ~/.config/google-chrome/Default/Extensions/
ls -la ~/.config/google-chrome/Default/Local\ Extension\ Settings/
```

3. Detect Chromium/Electron app caches outside the browser tree (Discord-style):

```bash
find ~/.config -maxdepth 4 -type d \( -name 'Cache' -o -name 'Code Cache' -o -name 'Local Storage' \) 2>/dev/null
```

4. Anti-phishing / malware-protection posture (macOS example path):

```bash
grep 'safebrowsing' ~/Library/Application\ Support/Google/Chrome/Default/Preferences
```

Look for `"enabled": true` in the safebrowsing block.

## Chrome history and downloads

When to use: recover visited sites, typed/clicked transitions, and the download chain (URL → file path → hash) — the fastest way to locate payloads dropped by a phish.

1. Copy the DBs first:

```bash
cp ~/.config/google-chrome/Default/History ./History_copy
```

2. Recent history with visit times:

```bash
sqlite3 ./History_copy "SELECT datetime((visits.visit_time/1000000)-11644473600,'unixepoch'), urls.url, urls.title FROM visits JOIN urls ON urls.id = visits.url ORDER BY visits.visit_time DESC LIMIT 200;"
```

3. Typed-URL-only rows (user input, not link clicks):

```bash
sqlite3 ./History_copy "SELECT url, title FROM urls WHERE id IN (SELECT url FROM visits WHERE transition & 1 = 1) ORDER BY last_visit_time DESC LIMIT 100;"
```

4. Transition-type reference (Chrome `visits.transition` bitmask):

| Bit | Meaning |
|---|---|
| 1 | link |
| 2 | typed |
| 4 | auto-bookmark |
| 8 | auto-subframe |
| 16 | form-submit |
| 32 | reload |
| 64 | keyword |
| 128 | keyword-generated |
| 256 | alternative |
| 512 | form-repost |

5. Download history with target path:

```bash
sqlite3 ./History_copy "SELECT datetime(start_time/1000000,'unixepoch'), target_path, tab_url, total_bytes FROM downloads ORDER BY start_time DESC;"
```

6. Download URL chain (redirect resolution):

```bash
sqlite3 ./History_copy "SELECT d.target_path, c.url FROM downloads d JOIN downloads_url_chains c ON c.id = d.id;"
```

7. Search keywords typed in the omnibox:

```bash
sqlite3 ./History_copy "SELECT term, url FROM keyword_search_terms ORDER BY last_visit_time DESC;"
```

8. Bookmarks:

```bash
sqlite3 ./History_copy "SELECT name, url FROM bookmarks WHERE type = 1;"
```

9. Form/autofill from `Web Data`:

```bash
sqlite3 "$CHROME_ROOT/Default/Web Data" "SELECT name, value FROM autofill;"
sqlite3 "$CHROME_ROOT/Default/Web Data" "SELECT name, value FROM form_history;" 2>/dev/null
```

10. Hash any recovered downloads before analysis:

```bash
sha256sum ~/Downloads/*
```

## Chrome cookies and session artifacts

When to use: session hijacking assessment, authenticated-session triage.

1. Cookie DB (Linux, newer Chrome): `~/.config/google-chrome/Default/Cookies` (older: `Cookies` in profile root). Copy, then:

```bash
sqlite3 ./Cookies_copy "SELECT host_key, name, path, expires_utc, is_secure, is_httponly, value FROM cookies ORDER BY host_key;"
```

2. Session/tab state: `Sessions/` directory — `Current Session`, `Current Tabs`, `Last Session`, `Last Tabs`.

```bash
ls -la ~/.config/google-chrome/Default/Sessions/
```

3. On Windows, `ChromeCookiesView` / `ChromeHistoryView` / `ChromeCacheView` read the live profile without manual extraction.

## Chrome stored logins

When to use: credential triage on a Chrome target. Preconditions differ per OS — the OS keychain/DPAPI context is required, so run in the owning user session (or with a lifted user context), not as an unrelated SYSTEM/root process.

| OS | Key material location | Note |
|---|---|---|
| Windows | `Login Data` + DPAPI blob (`encrypted_value` starts with `DPAPI`) | Decryptable only in the owning user context (or with the user's DPAPI master keys) |
| macOS | `Login Data` + Keychain | `encrypted_value` = Keychain password; needs keychain access |
| Linux | `Login Data` + `Local State` OSCrypt | PBKDF2 (`os_crypt.encrypted_key`) or v10 AES-CBC with `kdf` salt |

1. Enumerate stored logins (no decryption needed):

```bash
sqlite3 "$CHROME_ROOT/Default/Login Data" "SELECT origin_url, action_url, username_value, length(encrypted_value) FROM logins;"
```

2. Linux v10 key derivation check (do not dump the raw key into logs):

```bash
sqlite3 "$CHROME_ROOT/Default/Login Data" "SELECT origin_url, username_value, hex(substr(encrypted_value,1,3)) FROM logins;"
```

3. Windows: `Chrome Login Data` "Password" column is DPAPI-protected; export only after confirming you are operating under the owning user's token.
4. Verify any recovered credential against the live service; report hostname + username + auth result.

## Chromium extension local storage

When to use: password-manager extensions may hold vault key material. Preconditions for any real access: read access to the profile, a usable private key **and** passphrase, and an authorized recovery/authentication path to the server. Directory presence alone proves neither key presence nor vault access. A vault item containing an OS account password requires separate account-reuse verification.

1. Enumerate extension IDs and storage paths only (do not dump LevelDB contents):

```bash
ls -la "$CHROME_ROOT/Default/Local Extension Settings/"
ls -la "$CHROME_ROOT/Default/Local Extension Settings"/*/ | head -40
```

2. Map extension ID → name from the manifest:

```bash
cat "$CHROME_ROOT/Default/Extensions"/*/*/manifest.json | grep -E '"name"|"version"'
```

3. Report only the storage path; escalate to vault access only with the operator's explicit go-ahead and valid key material.

## Safari artifacts

When to use: macOS target. Preconditions: read access to `/Users/$User/Library/Safari` (full disk access may be required for some sub-items).

1. History (`History.db` → `history_visits` + `history_items`):

```bash
sqlite3 ~/Library/Safari/History.db "SELECT datetime(v.visit_time+978307200,'unixepoch'), i.url FROM history_visits v JOIN history_items i ON v.history_item = i.id ORDER BY v.visit_time DESC LIMIT 200;"
```

2. Download history:

```bash
plutil -p ~/Library/Safari/Downloads.plist
```

3. Bookmarks and top sites:

```bash
plutil -p ~/Library/Safari/Bookmarks.plist
plutil -p ~/Library/Safari/TopSites.plist
```

4. Extensions and notification permissions:

```bash
plutil -p ~/Library/Safari/Extensions.plist
pluginkit -m -A -D
plutil -p ~/Library/Safari/UserNotificationPermissions.plist
```

5. Last session tabs:

```bash
plutil -p ~/Library/Safari/LastSession.plist
```

6. Anti-phishing posture:

```bash
defaults read com.apple.Safari WarnAboutFraudulentWebsites
```

`1` = feature enabled.

## Opera artifacts

When to use: Opera target; format matches Chrome (history/downloads in `Opera/Default/` or the stable-profile directory).

1. List profile dirs:

```bash
ls -la ~/Library/Application\ Support/com.operasoftware.Opera/
ls -la ~/Library/Application\ Support/com.operasoftware.Opera/Opera\ Default/
```

2. Fraud protection state:

```bash
grep -o '"fraud_protection_enabled":[^,]*' ~/Library/Application\ Support/com.operasoftware.Opera/Opera\ Default/Preferences
```

Expect `"fraud_protection_enabled": true`.

## Edge (legacy) artifacts

When to use: Windows target with UWP Edge packages.

1. Profile root and packages:

```bash
ls -la "$LOCALAPPDATA\Packages"
ls -la "$LOCALAPPDATA\Packages\Microsoft.MicrosoftEdge_8wekyb3d8bbwe\AC"
```

2. Artifact paths (table):

| Artifact | Path |
|---|---|
| History / Cookies / Downloads | `%LOCALAPPDATA%\Microsoft\Windows\WebCache\WebCacheV01.dat` |
| Settings / Bookmarks / Reading list | `...\AC\MicrosoftEdge\User\Default\DataStore\Data\nouser1\<hash>\DBStore\spartan.edb` |
| Cache | `...\AC#!<hash>\MicrosoftEdge\Cache` |
| Last active session | `...\AC\MicrosoftEdge\User\Default\Recovery\Active` |

3. ESE database parsing (spartan.edb / WebCacheV01.dat): `ESEDatabaseView` on Windows; `strings` as a fallback for a first-pass triage:

```bash
strings -n 8 "$LOCALAPPDATA\Packages\Microsoft.MicrosoftEdge_8wekyb3d8bbwe\AC\MicrosoftEdge\User\Default\DataStore\Data\nouser1"/*/DBStore/spartan.edb | grep -iE 'http|title' | head -50
```

## Internet Explorer 11 artifacts

When to use: legacy Windows target (or an IE-installed environment) where `WebCacheVX.data` and `History` still exist.

1. Repair an inconsistent ESE DB before parsing. Precondition: `V01.log` mtime differs from `WebCacheV01.data` mtime → the database needs recovery:

```bash
cd "%LOCALAPPDATA%\Microsoft\Windows\WebCache"
esentutl /r V01 /d
```

2. Inventory the WebCache folder:

```bash
ls -la "%LOCALAPPDATA%\Microsoft\Windows\WebCache"
```

3. Parse with `ESEDatabaseView` (Containers table shows which table/segment holds each data stream, including cache entries belonging to other Microsoft apps such as Skype).
4. Cache inspection with `IECacheView` (needs the extracted cache folder). Metadata: filename, directory, access count, URL origin, and created/accessed/modified/expired timestamps.
5. Cookies with `IECookiesView`; persistent cookies on disk at `%APPDATA%\Microsoft\Windows\Cookies`, session cookies memory-only.

```bash
ls -la "%APPDATA%\Microsoft\Windows\Cookies"
```

6. Downloads metadata via `ESEDatabaseView` (URL, file type, download location); physical files:

```bash
ls -la "%APPDATA%\Microsoft\Windows\IEDownloadHistory"
```

7. Browsing history via `BrowsingHistoryView` against `%LOCALAPPDATA%\Microsoft\Windows\History` (access/modify times, access counts).
8. Typed URLs and their timestamps from the NTUSER.DAT registry hive:

| Key | Contents |
|---|---|
| `Software\Microsoft\InternetExplorer\TypedURLs` | last 50 typed URLs (entry names are `urlN`) |
| `Software\Microsoft\InternetExplorer\TypedURLsTime` | last-input FILETIME per URL |

9. File recovery fallback for deleted cache content: `photorec` on the WebCache folder.

## SQLite deleted-record recovery

When to use: history/bookmark tables appear truncated, or you need rows deleted before image acquisition. Precondition: the DB file retains free pages (no VACUUM / no secure-erase); carving works on the raw file, so work on a copy.

1. Tools: `sqlparse` (CLI) / `sqlparse_gui` (GUI) — carve deleted rows out of the SQLite file.
2. Copy and carve:

```bash
cp "$PROF/places.sqlite" ./places_copy.sqlite
sqlparse --recover ./places_copy.sqlite -o ./places_recovered.sqlite
sqlite3 ./places_recovered.sqlite ".tables"
```

3. If the salvage tool emits per-table SQL, execute it and query the recovered rows for URLs/titles:

```bash
sqlite3 ./places_recovered.sqlite "SELECT url, title FROM moz_places;"
```

4. Unallocated-page string extraction as a fallback:

```bash
strings -el "$PROF/places.sqlite" | grep -iE '^https?://' | sort -u
strings "$PROF/places.sqlite" | grep -iE '^https?://' | sort -u
```

## Cross-browser triage order

When to use: unknown-browser target or when time is short — collect in this order, cheapest and highest-signal first.

| Step | Artifact | Why |
|---|---|---|
| 1 | Downloads history + file hashes | Payloads and drop locations |
| 2 | History (typed URLs, form submits) | User intent and phish entry point |
| 3 | Bookmarks / TopSites | Curated targets, C2 panels |
| 4 | Cookies | Live sessions |
| 5 | Saved logins | Credential reuse paths |
| 6 | Extensions + local storage | Stolen secrets, unmanaged tooling |
| 7 | Cache / thumbnails / favicons | Retrieved content not otherwise visible |
| 8 | Custom dictionary (`persdict.dat`, `Custom Dictionary.txt`) | Operator vocabulary, possible credential hints |

## Reporting constraints

| Item | Rule |
|---|---|
| Secrets | Report only after live validation; never dump bulk credential stores into the report |
| Password-manager data | Report storage path and extension ID only; no LevelDB content, no key material |
| Root-equivalent claims | A decrypted web credential is not proof of root; require independent Unix-auth evidence |
| Profile tampering | All DB work on copies; never write into a live profile |
