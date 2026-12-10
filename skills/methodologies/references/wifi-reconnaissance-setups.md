# Wi-Fi Reconnaissance Field Playbook

## Purpose and Scope

Operational procedures for assembling, configuring, and validating a Wi-Fi reconnaissance rig that produces either (a) geolocated AP inventories or (b) raw 802.11/radiotap capture. Use this for authorized assessments only.

Two evidence classes exist:

| Evidence class | Produced by | Contents | Precondition |
|---|---|---|---|
| Survey inventory | Stock Android + WiGLE | BSSID, SSID, channel, security label, signal, GPS | App install + location permission |
| Raw capture | Monitor-mode radio (Linux/Nexmon) | 802.11 frames, radiotap, EAP/EAPOL, probe/assoc | Monitor-mode-capable chipset + driver + OS |

Choose the hardware from the required evidence. A survey rig is discreet and cheap; a monitor-mode rig is power- and storage-hungry and is required for client, probe, RSN, association, EAP/EAPOL, and handshake evidence.

## Radio Count and Band Assignment

**When to use:** Any multi-band assessment where traffic loss from channel hopping would invalidate findings.

Actions:
1. Size the rig from band count, not from adapter count preference.
2. Assign one radio per band: 2.4 GHz, 5 GHz, 6 GHz.
3. Add a fourth radio pinned to the authorized target's primary channel while the others continue discovery.
4. If 6 GHz is out of scope, two radios (2.4 GHz + 5 GHz) is the practical baseline.
5. With a single radio, run a broad survey to enumerate BSSs, then repeat only high-value locations with the radio locked to specific channels.
6. Record in the log that short client/handshake events may have been missed during hopping phases.

Physical constraint that drives this: one radio listens to one channel at a time. Hopping gives breadth with gaps on every channel. Kismet can split a channel list across multiple sources to reduce duplicate hopping and raise unique coverage.

Band role plan:

| Radio | Role |
|---|---|
| Radio 1 | Hop permitted 2.4 GHz channels only |
| Radio 2 | Hop permitted 5 GHz channels, including adapter-monitorable DFS channels |
| Radio 3 | Survey permitted 6 GHz channels; use RNR from lower bands to prioritize follow-up |
| Radio 4 | Fixed on authorized target primary channel for complete sequences |

Preconditions: regulatory domain set correctly (see "Regulatory and PHY Verification"); channel list derived from `iw` output for the actual hardware, never copied from another operator.

## Rig Platform Selection

**When to use:** Choosing a deployment form factor before procurement.

| Rig | Best use | Main limitation |
|---|---|---|
| Linux laptop + 2–4 USB radios | General assessments, live Wireshark, targeted capture, authorized injection | Visible; power hungry; antenna/connector strain |
| Raspberry Pi + powered USB hub + radios + GNSS | Headless wardriving, concealed surveys, fixed/distributed sensors | USB power, heat, storage wear, remote recovery |
| Rooted Android + Nexmon-compatible device | Discreet raw monitor capture | Device/chipset/firmware-specific; limited storage and multi-radio |
| Stock Android + WiGLE | Fast, discreet geolocated AP/BT/cellular inventory | Summaries only, no raw 802.11 |
| Flipper Zero + Wi-Fi Developer Board | Supplemental 2.4 GHz experiments | ESP32-S2: no 5 GHz, no 6 GHz |
| Multiple Kismet sensors | Large buildings, long observation windows | Time sync, network/log management, naming discipline |

### Linux laptop

**When to use:** Assessment alternates between broad discovery and detailed packet analysis.

Actions:
1. Select radios with different, well-supported chipsets; avoid several unknown adapters sharing one driver failure mode.
2. Use short USB extension cables to separate bulky adapters/antennas and relieve connector strain.
3. Run Kismet, airodump-ng, and Wireshark concurrently; store large PCAPNG files on internal media.
4. Use Ethernet or a separate management interface for remote access.
5. Never let the same radio carry the operator's network connection and act as a hopping monitor source — channel and mode changes break both roles.

### Raspberry Pi / small Linux sensor

**When to use:** The rig must run inside a bag, vehicle, or fixed location, or across multiple sensors feeding one server.

Actions:
1. Use a powered USB hub whenever several radios and a GNSS receiver are attached; unstable bus power causes dropped or vanishing adapters that mimic capture failures.
2. Use an SSD or high-endurance storage for long Kismet logs.
3. Configure clean shutdown and free-space monitoring.
4. Reserve Ethernet, USB gadget networking, or a dedicated Wi-Fi interface for management.
5. Confirm whether the Pi's internal radio supports required monitor features — depends on model, firmware, and driver.
6. For large sites, run one Kismet server and multiple remote capture sources.

### Flipper Zero + Wi-Fi Developer Board

**When to use:** Compact supplemental 2.4 GHz discovery or controlled experiments.

Actions:
1. Treat as supplemental only; the ESP32-S2 board has no 5 GHz or 6 GHz support.
2. Verify with third-party firmware what the device actually records before treating output as evidence.

### Stock Android + WiGLE

**When to use:** Only a geolocated AP/Bluetooth/cellular inventory is needed and discretion matters.

Actions:
1. Install the official WiGLE application.
2. Enable location permission.
3. Export and upload scan summaries.
4. Record the result as wardriving inventory, not raw-frame evidence — Android's normal API does not expose full management/client frames or radiotap metadata.

### Rooted Android + Nexmon

**When to use:** A raw-capture platform is required and the phone must stay inconspicuous.

Preconditions: root access AND the exact Broadcom/Cypress chipset, firmware, and Android build must appear in the Nexmon supported device/firmware matrix. Root alone does not confer compatibility. Nexmon is a firmware-patching framework enabling monitor mode and frame injection on listed combinations only.

Actions:
1. Verify the device/firmware combination against the Nexmon matrix.
2. Use the Nexmon monitor/injection-on-Android workflow (device-specific steps).
3. Optionally attach external USB radios over USB OTG — kernel driver availability and power delivery are less predictable than on Linux/Pi.
4. Test sustained capture, not merely interface detection.
5. Monitor temperature and storage consumption throughout.

## Distributed Kismet Capture

**When to use:** Building-wide survey requiring simultaneous coverage from multiple positions.

Preconditions:
- One Kismet server on the logging host.
- `kismet_cap_linux_wifi` helper per capture radio on each remote sensor.
- Server and helper on compatible releases. Kismet 2025-09-R1 changed the datasource protocol; older helpers need legacy protobuf support that newer server builds may omit.
- A datasource `-role` API key created.
- Transport protected by VPN or TLS reverse proxy. Do not expose the legacy unauthenticated TCP capture port to an untrusted network.

Actions:
1. Create a datasource-role API key on the server.
2. Name each source distinctly; verify each appears in the server's Datasources view.
3. Confirm WebSockets on the Kismet web port (normally 2501) is reachable from the sensor.
4. Launch the capture helper on each sensor with the example host, interface, and source name replaced.
5. Attach coordinates: `--fixed-gps` for a fixed sensor; a named metagps source plus MetaGPS API for a moving sensor. Do not substitute the server's GPS position for a remote radio's position.
6. Handle timestamps: Kismet uses server-side packet arrival timestamps by default. If sensor-side arrival time matters, synchronize both clocks first and set `timestamp=false` on that source.
7. If the link cannot carry full frames, choose one of `filter_mgmt=true` (retain management and EAPOL) or `truncate_data=true` (keep headers, drop data payloads) — each irreversibly discards data from the server log, so select only after establishing required evidence.

```bash
sudo kismet_cap_linux_wifi --connect capture.example.org:443 --ssl \
--apikey "$KISMET_SOURCE_KEY" \
--source 'wlan0:name=hall_north_24,band24ghz=true'
```

Note: the key is visible to local users able to inspect process arguments; keep sensors physically controlled.

## Kismet Source Definitions and Band Selection

**When to use:** Standing up a multi-radio survey with defined per-radio roles.

Preconditions: Kismet installed; radio role decided from `iw phy` capability plus regulatory domain, not from interface names.

Actions:
1. Give each source an explicit name.
2. Set band via the Linux Wi-Fi source band options (`band24ghz`, `band5ghz`, `band6ghz`) — source names alone do not select a band.
3. For a pinned radio, set `channel_hop=false` and `channel=<observed primary channel>`.
4. Launch with multiple `-c` sources on one command line; Kismet automatically splits hopping between compatible sources.
5. Verify each radio's actual channel assignment in the web UI.

```bash
# Two-radio survey when 6 GHz is out of scope.
sudo kismet -c 'wlan0:name=radio24,band24ghz=true' \
-c 'wlan1:name=radio5,band5ghz=true'

# Three independent radios, one band each.
sudo kismet -c 'wlan0:name=radio24,band24ghz=true' \
-c 'wlan1:name=radio5,band5ghz=true' \
-c 'wlan2:name=radio6,band6ghz=true'

# One radio fixed on the authorized target, another continuing discovery.
sudo kismet -c 'wlan0:name=target,channel_hop=false,channel=36' \
-c wlan1:name=survey
```

Preconditions for the third example: the target genuinely uses channel 36 and `wlan0` supports it. Substitute the observed primary channel — a copied channel number is not a setup.

## Regulatory and PHY Verification

**When to use:** Before building any channel plan, and again after any driver or regulatory change.

Actions:
1. Inventory physical PHY capabilities, monitor support, and supported frequencies.
2. Map interface names to physical PHYs so two names are not mistaken for two radios.
3. Read the active regulatory domain. Linux derives enabled channels and bandwidths from hardware capability AND the current domain; some channels carry no-IR or other restrictions.
4. Record adapter model/chipset, driver and firmware version, antenna, assigned channels, Kismet/aircrack-ng versions, and any capture gaps.

```bash
# PHY capabilities, monitor support, available frequencies.
iw phy

# Map interface names to physical PHYs.
iw dev

# Confirm active regulatory domain before building the channel plan.
iw reg get

# USB topology and negotiated link speeds for radios and GNSS.
lsusb -t
```

## GPS, Time, Power, and Storage

**When to use:** Every moving survey or multi-sensor deployment.

Preconditions: GNSS receiver attached and reachable by GPSD; clock source available for NTP.

Actions:
1. Confirm a valid GNSS fix before moving.
2. Keep the system clock synchronized to UTC across all sensors.
3. Name sensors consistently so records from separate Pis, phones, and laptops remain distinguishable.
4. Retain KismetDB or PCAPNG as the private evidence source. Kismet's WigleCSV logger only writes devices with a valid location and contains summarized network/location records, not raw packets.
5. Estimate storage with a short representative capture — busy channels with packet logging grow far faster than AP-only scan summaries.
6. Ensure the power bank sustains computer, powered hub, radios, and GNSS for the full route; test under load, since continuous capture draws more than initial enumeration.

```bash
# Read three GPSD reports; confirm fixes and timestamps are present.
gpspipe -w -n 3

# Confirm UTC synchronization before correlating several sensors.
timedatectl status

# Check capture storage before starting a long survey.
df -h
```

## Pre-flight Validation

**When to use:** Mandatory before departing for the route and after any hardware swap.

Actions:
1. Run a short stationary test before the real route.
2. Confirm every radio remains present and tunes to its assigned channels.
3. Confirm writes include radiotap data.
4. Confirm the intended sensor clock and location are applied.
5. Open the result and verify APs from every expected band appear — successful process startup does not prove useful capture.
6. Run a known-frame capture and an end-to-end parsing dry run.
7. Retain the untouched raw capture as the primary evidence.

```bash
# Capture-side sanity (tool of choice), then verify in Wireshark.
sudo airodump-ng --write /tmp/preeflight.cap --channel 36 --bssid <TARGET_BSSID> wlan0
tshark -r /tmp/preeflight.cap -Y 'radiotap' -c 20
```

Preconditions for the capture command: monitor mode already enabled on `wlan0`, channel 36 confirmed in `iw` for that PHY, and the BSSID observed in a prior survey.

## Assessment Checklist

| Item | Requirement |
|---|---|
| Authorization | Written scope, permitted locations/hours, active-test limits, data handling, emergency contact |
| Hardware | Adapters selected by chipset/driver/band; enough radios that hopping does not lose traffic |
| Roles | Each radio fixed to a role — survey, target-channel capture, injection/AP, management; antenna placement documented |
| Verification | Regulatory domain, monitor mode, channel lock, packet and injection behavior confirmed before arrival |
| Virtual interfaces | Interface combinations and single-channel constraints checked where one radio must serve AP plus monitor |
| Time/location | Clocks and GPS synchronized; sensor identifiers recorded; geotagging tested |
| Logistics | Encrypted storage sized, capture rotation configured, batteries/power banks sized, thermal management, spare cables and adapters |
| Covert deployments | Remote access and failure recovery verified without exposing an unauthorized management AP |
| Evidence | Known-frame capture and parsing dry run complete; untouched raw capture retained as primary |
| Reproducibility | Adapter model/chipset, driver and firmware versions, antenna, channels, tool versions, and capture gaps recorded |

## Related Playbooks

- Adapter and driver selection: *Hardware, Drivers and Linux*.
- Collection workflow and movement: *Wi-Fi Reconnaissance and Wardriving*.
- Android/Nexmon capture specifics: *Nexmon Monitor and Injection on Android*.
- Kismet parameter semantics: Kismet channels/hopping, datasources, Linux Wi-Fi source, remote capture, WigleCSV logging.
