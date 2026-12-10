## Scope Definition: What the Telegram APK Test Misses

**When to use:** Before touching a Mini App, decide whether the target is the native Telegram client, a bot's Mini App, or both. Testing only the APK leaves the Mini App's WebView behaviour, its outbound requests, and its declared privacy policy unexamined.

| Layer | Surface | Evidence source |
|---|---|---|
| Native Telegram UI | Bot chat, bot menus, permissions | UiAutomator2 UI XML |
| Mini App WebView | DOM, canvas, SPA state | Rendered HTML snapshot |
| Network | Startup vs. post-interaction flows | Burp request/response log |
| Declared data handling | Standard Telegram policy vs. bot-authored policy | Scraped policy text |

Action list:

1. Inventory every bot under assessment and record its Mini App entry point (menu button, inline keyboard, referral link, deep link).
2. Mark each Mini App as using a standard Telegram privacy policy or a custom one — custom policies require manual comparison later and cannot be auto-classified.
3. Treat the Telegram APK analysis and the Mini App analysis as separate deliverables; do not merge their findings.

## Preconditions and Toolchain

**When to use:** Before any run, verify all of the following, since each failure silently corrupts evidence rather than aborting the run.

| Requirement | Detail | Check command |
|---|---|---|
| ADB connectivity | Device serial known and authorized | `adb devices` |
| ChromeDriver | Must match Telegram's bundled WebView major version | `appium --allow-insecure uiautomator2:chromedriver_autodownload` |
| WebView debugging | WebView debug mode enabled so DOM can be extracted | enable via developer options / debuggable WebView |
| Intercepting proxy | Burp CA installed and trusted by device | trust user CA store on device |
| Global proxy | Device traffic routed to Burp | set in device Wi-Fi settings |
| Burp logging | Continuous request/response write to `BURP_LOG_FILE` | proxy configured with the log target |

Action list:

1. Confirm the device is visible to ADB and note the serial.
2. Install the Burp CA certificate on the device and validate it is trusted by the app process, not only by the browser.
3. Configure Burp to write continuously to the file named by `BURP_LOG_FILE` — the pipeline clears and copies this file to delimit runs, so it must be writable and kept open.
4. Install a ChromeDriver matching the WebView version Telegram ships.
5. Copy the environment template and fill in device serial, output paths, Burp paths, and ChromeDriver paths.

```
python3 -m venv venv && source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env # set device serial, output/Burp paths and ChromeDriver paths
```

## Evidence Capture Workflow

**When to use:** Run this sequence per bot. The ordering matters: the initialization snapshot must exist before any interaction, otherwise startup-time transmission cannot be distinguished from user-triggered transmission.

Action list:

1. Scrape the bot's standard or custom privacy policy and store it alongside the bot's artifacts, before launching the Mini App.
2. Enter the bot in NATIVE_APP context and capture the UI XML.
3. Launch the Mini App, switch into WEBVIEW context, and capture the rendered DOM HTML.
4. Snapshot the proxy log at this point — this is the initialization-phase traffic.
5. Exercise clickable DOM and canvas elements within a fixed action budget, recording for each action: the action taken, the URL/domain transition, and the click result.
6. Snapshot the proxy log again — this is the exploration-phase traffic.
7. Emit per-bot JSON findings and retain the interaction log.

| Snapshot | Context captured | Purpose |
|---|---|---|
| Native UI XML | NATIVE_APP | Telegram-side entry flow |
| Rendered DOM HTML | WEBVIEW | Data rendered but not necessarily transmitted |
| Proxy log A | Pre-interaction | Automatic startup transmission |
| Proxy log B | Post-interaction | Data sent only after an explicit action |

## Local Execution

**When to use:** Single-bot verification of the pipeline on a workstation with direct USB access, before scaling.

Action list:

1. Start Appium with the ChromeDriver downloader enabled.
2. Run the automator against the single target bot.
3. For multiple bots, use the batch script.

```
appium --allow-insecure uiautomator2:chromedriver_autodownload
python Automator.py @TargetBot
# batch mode: bash ./script.sh
```

## Containerised Pipeline with a USB Device

**When to use:** The Python pipeline runs in Docker while the USB device stays attached to the host. Keep ADB, Appium, ChromeDriver, and Burp on the host; expose only the control endpoints the container needs.

Action list:

1. Restart the ADB server so it listens on all interfaces rather than loopback only.
2. Start Appium bound to `0.0.0.0`.
3. Build the container image.
4. Run the pipeline inside the container against the target bot.

```
adb kill-server && adb -a -P 5037 nodaemon server &
appium --address 0.0.0.0 --allow-insecure uiautomator2:chromedriver_autodownload
docker compose build
docker compose run --rm pipeline python Automator.py @TargetBot
```

## Exposed Service Hardening

**When to use:** Whenever the ADB server or Appium bind to a non-loopback address. Both options deliberately widen the listening surface; treat them as temporary and closed them immediately after the run.

Action list:

1. Restrict ports 5037 and 4723 to the container's bridge address with the host firewall.
2. Verify no other host on the network can reach either port.
3. Stop the exposed ADB server and Appium after the run completes.

| Port | Service | Exposure | Mitigation |
|---|---|---|---|
| 5037 | ADB server | Full device control | Host firewall to container subnet only; kill after run |
| 4723 | Appium | Automation control | Host firewall to container subnet only; stop after run |

## Results Review and Triage

**When to use:** After each run, correlate the artifacts to decide what actually left the device versus what was merely rendered.

Action list:

1. Read the UI XML and the Mini App HTML side by side; list every sensitive-looking value present.
2. Read both Burp traffic phases; extract the corresponding hosts, parameters, and payloads.
3. Diff the two phases to separate values transmitted automatically at startup from values transmitted only after an interaction.
4. Classify standard Telegram policies against the observed flows automatically.
5. Compare custom policies line by line against observed flows — this remains a manual pass.
6. Record any value found in the HTML but absent from the proxy traces as rendered-only, and any value in the proxy traces with no UI counterpart as undeclared transmission.

| Artifact | Reads as |
|---|---|
| UI XML | Native Telegram screen structure and bot controls |
| Mini App HTML | Data rendered inside the WebView |
| Privacy-policy copies | Declared handling, standard or custom |
| Phase-specific Burp traffic | Actual egress, split by phase |
| Interaction logs | Which action triggered which request |
| JSON reports | Extracted sensitive-data indicators |

Action list:

1. Carry every rendered-only and undeclared-transmission entry into the Mini App's own findings file, not into the Telegram APK findings.
2. Flag custom-policy bots where declared handling and observed egress disagree, with the exact phase and request that proves it.
