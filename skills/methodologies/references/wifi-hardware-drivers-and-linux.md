# Wi-Fi Field Playbook: Hardware, Drivers & Linux

## Adapter Capability Inventory

**When to use:** First action on any Wi-Fi engagement, and again whenever results look wrong. A tool reporting success does not prove a raw frame was transmitted unchanged — firmware may rewrite sequence/duration fields, change rate, encrypt, or drop malformed frames on receive. Only independent over-the-air capture proves what hit the air.

1. Map interfaces, PHY, and driver before touching anything. Product names lie: vendors ship different chipsets under the same USB model.
2. Confirm the target adapter is not `phy0` by assumption — read the names printed by `iw dev`.
3. Record USB ID, antenna/connector, and supported bands; the `iw phy` output beats the marketing name because USB adapters get silently revised.
4. Verify the capability the task actually needs: passive recon = monitor-mode receive; Evil Twin = AP mode; research attacks = firmware that preserves normally-generated fields.

```bash
# List network interfaces and their link state.
ip -brief link
# List wireless interfaces and their current operating modes.
iw dev
# Show supported modes, interface combinations, bands and frequencies for this PHY.
iw phy phy0 info
# Check whether hardware or software radio blocking is active.
rfkill list
# Check NetworkManager's view of each radio before changing a connection.
nmcli device status
# Identify the adapter driver and firmware.
ethtool -i wlan0
# Resolve the kernel driver bound to the interface.
readlink -f /sys/class/net/wlan0/device/driver
```

Capability matrix to confirm and record per adapter:

| Capability | Verification command | Notes |
|---|---|---|
| Monitor mode + radiotap | `iw dev wlan0 set type monitor` | Must capture radiotap, not Ethernet |
| Raw injection | `sudo aireplay-ng --test wlan0mon` | Separate from injection support listed by `iw` |
| 2.4 / 5 / 6 GHz | `iw phy phy0 info` | 6 GHz needs capable hw, driver, firmware, reg mode |
| Managed mode | `nmcli device wifi list ifname wlan0` | Default mode for client work |
| AP mode | `iw phy phy0 info` | Must list AP under supported interface modes |
| Concurrent VIFs | `iw phy phy0 info` | Read *valid interface combinations* and `#channels` |
| Stable upstream driver | `readlink -f /sys/class/net/wlan0/device/driver` | Vendor out-of-tree drivers inject worse |

## Regulatory Domain and Legal Channels

**When to use:** Before any transmit or scan, and after changing adapters. The country code is a regulatory hint, not an unlock: it does not enable disabled channels, bypass DFS radar checks, or lift 6 GHz transmit restrictions. Set the code only for the country where the radio physically operates.

1. Read the current global and per-PHY domain.
2. Set the code for the actual operating country (`ES` = Spain example).
3. Re-read `iw phy` — self-managed devices may stay more restrictive than the global table.
4. Interpret flags: `(disabled)` = unavailable; `no IR` = device may not initiate radiation there.
5. Never spoof a country code to defeat either restriction. Some 6 GHz deployments limit active scans/AP operation to specific power and location classes — a receiver failing to tune or find a BSS is not proof no 6 GHz BSS exists.

```bash
# Show the current global and, where present, per-PHY regulatory domain.
iw reg get
# Set the actual operating country; ES is only the example for Spain.
sudo iw reg set ES
# Recheck the allowed frequencies and flags for the test adapter.
iw phy phy0 info
```

Channel reference (examples, not a promise of local legality). The same channel number means different frequencies per band — always qualify with MHz when ambiguous.

| Band | Example channels | Center frequency (MHz) | Operational point |
|---|---|---|---|
| 2.4 GHz | 1 / 6 / 11 | 2412 / 2437 / 2462 | Default airodump-ng band; good 20 MHz capture start |
| 5 GHz | 36 / 100 | 5180 / 5500 | Ch 100 is DFS-controlled: radar check + dwell before transmit |
| 6 GHz | 5 | 5975 | Requires 6 GHz hw, driver, firmware and permitted reg mode |

## Managed-Mode Client with NetworkManager

**When to use:** Validating a lab SSID or profile before a rogue-AP or monitor-mode run. nmcli creates a basic profile only for open, WEP or WPA-PSK; Enterprise or WPA3 profiles must already carry their exact EAP method, certificate policy and security settings.

1. Let NetworkManager own the supplicant, keys, IP and routes.
2. Scan with a fresh request; note that scanning transmits probe requests — use a receive-only monitor for a true passive baseline.
3. Connect, then read back BSSID, frequency and link state.
4. For a hidden lab SSID, add `hidden yes` to the initial connect command; directed probes will reveal that SSID.
5. Never place a production password on a command line — use `--ask`.

```bash
# List APs known to NetworkManager, requesting a fresh scan on this adapter.
nmcli device wifi list --rescan yes ifname wlan0
# Connect to an open lab SSID and create/reuse its connection profile.
nmcli device wifi connect "Lab-Open" ifname wlan0
# Connect to a password-protected lab SSID without exposing the secret in shell history.
nmcli --ask device wifi connect "Lab-WPA2" ifname wlan0
# Activate an existing Enterprise profile with its pinned EAP/CA settings on one AP.
nmcli connection up id "Enterprise-Lab" ifname wlan0 ap 00:11:22:33:44:55
# Inspect the current BSSID, frequency and link state.
iw dev wlan0 link
# Inspect assigned addresses and NetworkManager state.
nmcli device show wlan0
# Disconnect the test client when the association check is complete.
nmcli device disconnect wlan0
```

## Dedicated wpa_supplicant Client

**When to use:** Protocol-specific association (custom EAP, pinned CA, vendor IE) that NetworkManager cannot express. Requires: two physical adapters if a lab AP also runs, and NetworkManager released from that adapter — never run two supplicants on one interface. `wpa_supplicant` performs association and key negotiation only; it does not request an IP. Run a DHCP client separately if the lab AP offers DHCP, or configure the lab's assigned static address.

1. Release the dedicated client adapter from NetworkManager.
2. Bring the managed-mode station up so the supplicant can scan.
3. Store the `network={...}` block from the protocol page in a root-readable file, mode 0600 if it holds a password or private-key path.
4. Start the supplicant in the foreground; read association/EAP messages.
5. Confirm negotiated state and BSSID from a second terminal.
6. Stop the supplicant *before* restoring NetworkManager management.

```bash
# Detach only the dedicated client adapter before running a separate supplicant.
sudo nmcli device set wlan1 managed no
# Ensure the managed-mode station is up before the supplicant scans.
sudo ip link set wlan1 up
# Restrict access to a saved profile containing a lab password or private-key path.
sudo chmod 600 /tmp/lab-client.conf
# Start the supplicant in the foreground and inspect its association/EAP messages.
sudo wpa_supplicant -i wlan1 -D nl80211 -c /tmp/lab-client.conf
# In another terminal, inspect the negotiated link and supplicant state.
sudo wpa_cli -i wlan1 status
```

Assume `wlan0` = hostapd radio, `wlan1` = client radio, two physical adapters. Association ≠ Internet access. An AP also needs its own deliberate IP/DHCP/uplink setup if the test needs layer-3 traffic.

## Band and Channel Pinning on a Saved Profile

**When to use:** Comparing 2.4, 5 and 6 GHz BSSIDs of one SSID. A channel restriction must be paired with its band because channel numbers overlap. These commands mutate the saved profile and take effect on its next activation — record and restore the original values.

1. Inspect the profile's existing band, channel and BSSID restrictions.
2. Apply exactly one band/channel pairing (the three examples are alternatives, not a sequence).
3. For 6 GHz, remember the profile also needs a WPA3/OWE security configuration — setting `band 6GHz` does not create one.

```bash
# Inspect the lab profile's existing band, channel and BSSID restrictions.
nmcli -f 802-11-wireless connection show "Lab-WPA2"
# Restrict the lab profile to the 2.4 GHz band and channel 6.
nmcli connection modify "Lab-WPA2" 802-11-wireless.band bg 802-11-wireless.channel 6
# Alternatively restrict it to 5 GHz channel 36 for a separate test.
nmcli connection modify "Lab-WPA2" 802-11-wireless.band a 802-11-wireless.channel 36
# On a compatible 6 GHz test profile, use that band's unambiguous band identifier.
nmcli connection modify "Lab-WPA3" 802-11-wireless.band 6GHz 802-11-wireless.channel 5
```

Band identifiers: `bg` = 2.4 GHz, `a` = 5 GHz, `6GHz` = 6 GHz.

## Prepare an AP-Capable Interface

**When to use:** Any rogue AP, Evil Twin or hostapd-based lab AP. Preconditions: `iw phy` lists AP under supported interface modes, the channel is legal locally, and NetworkManager is not managing that adapter. The examples use `wlan0` / 2.4 GHz channel 6 to avoid a 5/6 GHz or DFS assumption — substitute the real radio and legal channel. AP on `wlan0` plus client on `wlan1` needs two physical adapters unless `iw phy` explicitly permits the concurrent combination.

1. Verify AP mode and channel availability.
2. Release only the AP adapter from NetworkManager.
3. Start hostapd in the foreground with the protocol page's saved profile.
4. Confirm the AP interface and operating channel from a second terminal.
5. hostapd handles beacons, association and link security only — it does not assign IPs, bridge Ethernet, route, or run a captive portal. Restore adapter management only after stopping hostapd.

```bash
# Verify that the test PHY supports AP mode and the selected channel.
iw phy phy0 info
# Release only the dedicated AP adapter from NetworkManager.
sudo nmcli device set wlan0 managed no
# Start the protocol page's saved hostapd profile in the foreground.
sudo hostapd /tmp/lab-wpa2-ap.conf
# From another terminal, inspect the AP interface and its operating channel.
iw dev wlan0 info
```

## Detach NetworkManager and Switch to Monitor Mode

**When to use:** Manual monitor-mode transition on a dedicated adapter, when airmon-ng would kill services you need running. NetworkManager and wpa_supplicant can retune or reconfigure an interface mid-capture. Record the adapter's previous state and restore it afterwards.

1. Stop NetworkManager from auto-reassociating the test adapter.
2. Bring the interface down before changing 802.11 type.
3. Set type `monitor`, bring the interface up.
4. Confirm actual name, type, PHY and channel.
5. Reverse in order: down → `type managed` → up → re-enable NM → re-activate the saved profile.

```bash
# Stop NetworkManager from automatically reassociating this dedicated adapter.
sudo nmcli device set wlan0 managed no
# Bring the interface down before changing its 802.11 type.
sudo ip link set wlan0 down
# Change the interface from station/managed to monitor mode.
sudo iw dev wlan0 set type monitor
# Bring the monitor interface back up.
sudo ip link set wlan0 up
# Confirm the actual interface name, type, PHY and channel.
iw dev wlan0 info
```

```bash
# Stop capture tools, then bring the monitor interface down.
sudo ip link set wlan0 down
# Restore station/managed mode on the same interface.
sudo iw dev wlan0 set type managed
# Bring the station interface up again.
sudo ip link set wlan0 up
# Return control of this adapter to NetworkManager.
sudo nmcli device set wlan0 managed yes
# Reconnect the saved lab profile when needed.
nmcli connection up id "Lab-WPA2" ifname wlan0
```

## airmon-ng Monitor Workflow

**When to use:** Aircrack-ng toolchain (airodump-ng, aireplay-ng) where the manual `iw` path is not desired. `airmon-ng check kill` terminates networking services and can interrupt *all* radios on the host, not just `wlan0` — it is unnecessary when NetworkManager has already released the adapter. Record what was running so it can be restored; `systemctl restart NetworkManager` is appropriate only on hosts that actually use that service.

```bash
# List processes that may retune or manage the radio.
sudo airmon-ng check
# Only on a dedicated test adapter/host, stop conflicting network services.
sudo airmon-ng check kill
# Let airmon-ng create a monitor interface; check the name it prints.
sudo airmon-ng start wlan0
# Stop the monitor interface created by airmon-ng after the test.
sudo airmon-ng stop wlan0mon
```

## Channel Control on a Monitor Interface

**When to use:** Before every fixed-channel capture. A monitor interface receives useful traffic only while its PHY sits on the target frequency; airodump-ng, Kismet and other scanners retune the PHY themselves — stop channel hopping before relying on a fixed tune. Use MHz for 6 GHz because channel numbers overlap across bands.

1. Tune to the target channel/width.
2. Use `freq <MHz>` when the band is ambiguous or the channel number is reused.
3. For wide channels, specify the block center as the second value (primary, center, width form).
4. Confirm what the kernel actually selected.

```bash
# Tune to 2.4 GHz channel 6 at 20 MHz.
sudo iw dev wlan0mon set channel 6 HT20
# Tune to 5 GHz channel 36 at 20 MHz.
sudo iw dev wlan0mon set channel 36 HT20
# Tune directly to 5 GHz channel 36 by its unambiguous center frequency.
sudo iw dev wlan0mon set freq 5180
# When a compatible radio and capture task require the 80 MHz block around channel 36,
# use 5180 MHz as the primary frequency and 5210 MHz as the block's center frequency.
sudo iw dev wlan0mon set freq 5180 80 5210
# Tune to 6 GHz channel 5 only if 5975 MHz is supported and permitted locally.
sudo iw dev wlan0mon set freq 5975
# Confirm which channel and PHY the kernel actually selected.
iw dev wlan0mon info
```

Wide-channel caveat: 40/80/160 MHz also has a width and center-frequency configuration chosen by the AP/driver. Inspect `iw dev` and the captured operation elements instead of assuming a 20 MHz tune sees every subchannel. A channel marked radar detection or `no IR` cannot be transmitted on immediately. On 6 GHz, reg mode, firmware and adapter may further restrict scanning, AP mode and injection.

## Virtual Interface Combination Check

**When to use:** Before designing any two-role (AP + monitor, or client + monitor) workflow on one radio. A VIF is another netdev backed by the same PHY — it creates no extra transmitter, receiver or channel context. Two different blocks matter: *supported interface modes* (roles individually) and *valid interface combinations* (roles simultaneously, max counts, number of simultaneous channel contexts).

1. Map the existing interface to its physical radio.
2. Read the whole combination section, including `#channels` and maximum interface counts.
3. Every limit in one complete tuple must be satisfied; limits from separate tuples cannot be mixed.
4. `#channels <= 1` means an AP on channel 6 forces every other VIF on that PHY to channel 6. `#channels <= 2` advertises two contexts for that combination, but firmware may time-slice them and degrade capture fidelity.
5. Some mac80211 monitor interfaces are implemented as software interface types and may not be counted in the tuple — creation can succeed even when `monitor` is absent from the printed entry. Best-effort; verify after the AP/client role is live.
6. Remember `wlan0` is itself a VIF: if left active it consumes an interface slot and a channel context. Bring it down or account for it. Deleting `wlan0` is normally unnecessary.

```bash
# Map the existing interface to its physical radio.
iw dev

# Show every role, concurrency tuple and channel limit advertised by this radio.
iw phy phy0 info

# Print only the concurrency section when reviewing a long capability listing.
iw phy phy0 info | sed -n '/valid interface combinations:/,/software interface modes/p'
```

## AP + Monitor Virtual Interface on One Radio

**When to use:** Capturing exactly what a rogue/test AP transmits and receives. Both VIFs share the AP's channel. Preconditions: the combination tuple permits one managed-family VIF plus one monitor VIF, and `#channels` is at least 1.

1. Release the original VIF from NetworkManager and bring it down so it does not take a third role or channel.
2. Create the AP-facing VIF as `managed` with a distinct locally administered MAC; hostapd flips it to AP mode over nl80211.
3. Create the monitor VIF with a different MAC.
4. Bring up the monitor VIF only; let hostapd configure `ap0`.
5. Confirm both devices belong to `phy0` with distinct addresses.
6. Start hostapd first — once it owns the channel, do not retune `mon0`; it follows the PHY.
7. Capture on `mon0`; run any bounded injection test from `mon0`.

```bash
# Stop the original VIF from adding an unintended third active role or channel owner.
sudo nmcli device set wlan0 managed no

# Keep the original VIF present but inactive while ap0 and mon0 use the PHY.
sudo ip link set wlan0 down

# Create the hostapd-facing VIF with its own locally administered MAC address.
sudo iw phy phy0 interface add ap0 type managed addr 02:00:00:00:10:01

# Prevent NetworkManager from trying to use the dedicated AP VIF as a station.
sudo nmcli device set ap0 managed no

# Create a separate monitor VIF on the same PHY with a different MAC address.
sudo iw phy phy0 interface add mon0 type monitor addr 02:00:00:00:10:02

# Bring up the monitor VIF; hostapd will bring/configure ap0 through nl80211.
sudo ip link set mon0 up

# Confirm that both devices belong to phy0 and have distinct addresses.
iw dev
```

```bash
# Start the AP and let hostapd change ap0 into AP mode on channel 6.
sudo hostapd /tmp/vif-ap.conf

# Confirm that the AP and monitor VIF still belong to the same PHY/channel.
iw dev

# Capture the shared channel with Radiotap and raw 802.11 headers.
sudo tcpdump -i mon0 -s 0 -w vif-ap-monitor.pcap

# If injection is supported, send a bounded same-channel deauthentication test without stopping ap0.
sudo aireplay-ng --deauth 3 -a "${AP_BSSID}" -c "${CLIENT_MAC}" mon0
```

Minimal reviewed AP config (open, to show only the VIF relationship — use the protocol-specific profile for a real test):

```
interface=ap0
driver=nl80211
ssid=VIF-Demo
country_code=ES
hw_mode=g
channel=6
```

Notes: upstream `iw` deliberately rejects the user-facing `type ap` form and tells you to run a management daemon; its internal `__ap` type still does not configure beacons, auth or keys. Creating `ap0` as `managed` and handing it to hostapd is the portable workflow.

Concurrency has costs: capture copies and decodes frames in the host, while injection and AP traffic compete for the same RF queues and airtime. `htop`/`iftop` reveal host CPU or IP throughput but do not measure channel occupancy — compare AP latency/loss and inspect counters plus survey channel-time/busy-time.

```bash
# Compare per-interface packet, drop and error counters during concurrent operation.
ip -s link show dev ap0

# Inspect channel active/busy time when the driver exports survey data.
sudo iw dev ap0 survey dump
```

Seeing locally transmitted frames in `mon0` does not prove they went over the air — use a second physical receiver to validate injection, sequence fields and exact RF transmission. A channel-hopping tool started on `mon0` can retune or disrupt `ap0` when the combination has only one channel context.

## Managed Client + Monitor Virtual Interface on One Radio

**When to use:** Keeping a live client association while capturing its current channel. NetworkManager or `wpa_supplicant` continues to own `wlan0`; `mon0` is only the capture view.

1. Record the managed connection and its current frequency.
2. Add the same-PHY monitor VIF with a unique locally administered MAC.
3. Bring up the monitor view without changing `wlan0`'s role.
4. Verify both VIFs, their MACs, and the channel owned by `wlan0`.
5. Capture.

```bash
# Display the managed connection and its current frequency before adding the VIF.
iw dev wlan0 link

# Add a same-PHY monitor VIF with a unique locally administered MAC address.
sudo iw dev wlan0 interface add mon0 type monitor addr 02:00:00:00:20:02

# Bring up the monitor view without changing wlan0's managed role.
sudo ip link set mon0 up

# Verify both VIFs, their MAC addresses and the channel currently owned by wlan0.
iw dev

# Capture the channel used by the managed connection.
sudo tshark -i mon0 -w managed-and-monitor.pcapng
```

Caveats: the capture follows the PHY, not an independent tune request. Roaming or a scan by the managed interface changes the channel or creates off-channel gaps; forcing `mon0` to another channel may fail, disconnect `wlan0`, or retune both. Monitor reception alongside an active role is explicitly best-effort on some hardware — cross-check with a second receiver before concluding a frame was never sent.

## Virtual Interface Cleanup

**When to use:** Immediately after any VIF workflow, before returning the adapter to other use.

1. Stop hostapd and all capture tools first.
2. Delete only the VIFs you created.
3. Bring the original VIF back up.
4. Return it to NetworkManager if NM managed it before the test.
5. Confirm the layout is restored.

```bash
# Delete the temporary monitor interface.
sudo iw dev mon0 del

# Delete the temporary AP-facing interface after hostapd has stopped.
sudo iw dev ap0 del

# Bring the original VIF back after the two-role workflow has ended.
sudo ip link set wlan0 up

# Return the original VIF to NetworkManager when it managed the adapter before the test.
sudo nmcli device set wlan0 managed yes

# Confirm that the original interface and PHY layout are restored as expected.
iw dev
```

Failure signatures for combinations: `Operation not supported`, `Device or resource busy`, a disconnect when the second VIF comes up, or the AP dying when the monitor retunes. These mean unsupported combination, exceeded interface/channel limit, conflicting network manager, or firmware restriction. Creation success proves only that the kernel accepted it — validate both roles stay operational and the capture holds the expected frames. Use two physical adapters when the combination is absent or roles need different channels.

## Power Saving and Transmit Power

**When to use:** Repeatability of lab client runs, and range/lawfulness checks. Power saving makes clients miss traffic during repeatable tests; power changes affect range and legal compliance. Neither overrides hardware or regulatory maximums. `mBm` = 100 × dBm, so 1000 = 10 dBm.

1. Read the current power-save state.
2. Disable it for a short reproducible test.
3. Restore it if it was previously enabled.
4. Set a conservative TX-power limit only where the driver supports it; return to `auto` afterwards.

```bash
# Check whether this interface currently uses Wi-Fi power saving.
iw dev wlan0 get power_save
# Disable power saving for a short, reproducible client test.
sudo iw dev wlan0 set power_save off
# Restore power saving after the test if it was previously enabled.
sudo iw dev wlan0 set power_save on
# Set a conservative 10 dBm transmit-power limit where the driver supports it.
sudo iw dev wlan0 set txpower limit 1000
# Return transmit-power selection to the driver/regulatory default.
sudo iw dev wlan0 set txpower auto
```

Do not raise TX power just to make a distant attack work: the driver may refuse or clamp the value, and an AP profile or NetworkManager may later overwrite the temporary setting.

## Capture Validation

**When to use:** Before trusting any capture-based result, and after any driver/adapter swap. Validation must prove frames arrive with expected 802.11 + Radiotap headers on the chosen channel; successful interface creation says nothing about what firmware delivers.

1. Record raw traffic without truncation.
2. Inspect management frames and fields in the saved capture.
3. List nearby APs with their advertised ENC/CIPHER/AUTH.
4. Verify the file's link type: an Ethernet link type means the capture point sits too high in the stack for raw 802.11 analysis.

```bash
# Record raw traffic without truncating packets.
sudo tcpdump -i wlan0mon -s 0 -w baseline.pcap
# Inspect the relevant frames and fields in the saved capture.
tshark -r baseline.pcap -Y 'wlan.fc.type == 0' -c 20
# Display nearby APs and their advertised ENC/CIPHER/AUTH on 2.4 and 5 GHz.
sudo airodump-ng --band abg wlan0mon
```

`tcpdump` writes classic PCAP here (`.pcap`, not `.pcapng`). Confirm radiotap/802.11 link type and presence of beacons on the expected channel. Airodump-ng hops channels unless constrained; default band is 2.4 GHz, `--band abg` adds supported 5 GHz channels, and 6 GHz coverage depends on the installed release and radio.

## Injection Validation

**When to use:** Before running any injection-dependent attack, and whenever injection results look inconsistent with the expected effect.

1. Run the adapter self-test.
2. Capture the test from a *second* adapter and compare.
3. Expect firmware to acknowledge an injection request while rewriting, reordering or dropping the frame — the wifi-injection test suite exists precisely to detect this. Linux 5.11+ carries the related radiotap/injection improvements, but adapter firmware can still impose restrictions.

```bash
# Verify that the adapter can inject 802.11 frames.
sudo aireplay-ng --test wlan0mon
```

## MAC Address Changes

**When to use:** MAC-based admission tests, deauth/association experiments, and reducing device fingerprinting. Preconditions: interface must be *down* to change its address; never duplicate an active client's MAC on the same network; use a locally administered unicast address (first octet `02`); record the original first.

1. Record the original and current addresses.
2. Bring the interface down.
3. Set the test MAC, bring it back up, verify what Linux reports.
4. Restore the original with the same down → set → up sequence.

```bash
# Record the original and current addresses before the test.
ip link show dev wlan0
# Bring the interface down before changing its address.
sudo ip link set wlan0 down
# Set a locally administered unicast test MAC.
sudo ip link set wlan0 address 02:00:00:00:00:01
# Bring the interface back up and verify what Linux now reports.
sudo ip link set wlan0 up
ip link show dev wlan0
```

NetworkManager-managed stations may replace a temporary `ip` change on association. For a saved test profile, its own setting is more predictable — inspect and record the existing value, and restore *that* value (not a blind `permanent`):

```bash
# Record the original profile MAC policy before the test.
nmcli -f 802-11-wireless connection show "Lab-WPA2"
# Use a fresh locally administered address when activating this test profile.
nmcli connection modify "Lab-WPA2" 802-11-wireless.cloned-mac-address random
# Example: use the permanent hardware address if that was the original policy.
nmcli connection modify "Lab-WPA2" 802-11-wireless.cloned-mac-address permanent
```

Connection MAC randomization and scan-time MAC randomization are separate NetworkManager controls, and both only change the Linux/NetworkManager address — not necessarily what firmware or an attack tool emits. `hcxdumptool` manages its own address space and explicitly advises against combining it with `macchanger`.

macchanger is an alternative for a dedicated, unmanaged adapter — not an extra layer on top of a NetworkManager profile. It suits MAC-based admission testing on open/WEP networks; a spoofed MAC alone does not bypass WPA/EAP cryptography. `macchanger -r` may not obey a local-administered-address policy; use `-m` for an explicit LAA unicast address while the interface is down, and verify before bringing it up.

```bash
# Bring the dedicated test adapter down before changing its address.
sudo ip link set wlan0 down
# Randomize its address with macchanger for a scoped MAC-admission test.
sudo macchanger -r wlan0
# Bring it up and verify the address that will be used on air.
sudo ip link set wlan0 up
# Read the effective address before associating.
ip link show dev wlan0
```

## Failure Triage

**When to use:** Any unexpected tool result. Most apparent tool failures originate below the tool — radio state, regulatory policy, driver support, or an invalid concurrent-interface combination.

| Symptom | First checks |
|---|---|
| No frames | rfkill, channel, antenna, monitor link type, USB passthrough |
| Frames captured but no injection | driver/firmware, regulatory restrictions, injection self-test |
| Works at 2.4 but not 5/6 GHz | `iw phy`, regdomain, chipset revision, channel width |
| `Operation not permitted` / `Device or resource busy` | permissions, NM/supplicant/hostapd channel ownership, unsupported VIF combination |
| hostapd rejects interface | AP mode present in `iw phy`, interface still NM-managed, channel unavailable |
| Capture stops when AP starts | invalid concurrent-interface combination or single-channel PHY |
| Behaviour changed after an update | compare installed version against upstream CLI docs |

```bash
# Check whether Wi-Fi is soft- or hard-blocked before blaming the driver.
rfkill list
# Clear a software Wi-Fi block; a physical hardware switch still needs attention.
sudo rfkill unblock wifi
# Inspect the latest kernel messages for firmware, USB or regulatory failures.
sudo journalctl -k -b -n 80
```

## Android and Nexmon

**When to use:** Only when a Broadcom Android device is explicitly in scope and its firmware build matches. Firmware builds are device-specific — do not flash a patch merely because the chipset family matches. Broadcom firmware patched by Nexmon can expose monitor mode and injection on supported Android devices. Verify the specific device build's compatibility before flashing; keep a recovery path (backup/bootloader) ready, since a wrong build can brick the radio.

## Assessment Checklist

- [ ] Record each adapter's chipset, USB ID, kernel driver, firmware, antenna/connector, and supported 2.4/5/6 GHz channels.
- [ ] Verify managed, monitor, AP, mesh and injection separately — a mode listed by `iw` is not proof that injection works.
- [ ] Inspect *valid interface combinations*, max concurrent interfaces and `#channels`; assign distinct MACs to virtual interfaces.
- [ ] Confirm regdomain, permitted frequencies, DFS state and channel width before capture or AP operation.
- [ ] Identify NetworkManager, wpa_supplicant, iwd and other processes that may retune or reclaim the test adapter.
- [ ] Validate capture with known beacons/data; validate injection against a controlled receiver while observing acknowledgements/effect.
- [ ] Check channel lock, power saving, TX power and USB stability during sustained capture.
- [ ] Record original interface names/MACs; restore managed mode, MAC address and network services after testing.
- [ ] Keep at least one independent capture radio where the attack and the evidence collection must stay on a stable channel.
