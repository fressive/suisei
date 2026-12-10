# Wi-Fi Reconnaissance & Wardriving Field Playbook

## Preconditions & Setup

**When to use:** Before any Wi-Fi assessment, to establish hardware, regulatory, and scope constraints that make the rest of the playbook valid.

| Item | Requirement | Notes |
|---|---|---|
| Regulatory domain | `iw reg get` shows a country domain set | Channel availability, DFS, no-IR differ per country; never reuse a generic channel list |
| Radio count | 3 independent capture radios (2.4 / 5 / 6 GHz) + 1 fixed target radio | 2 radios is the practical minimum when 6 GHz is out of scope |
| 6 GHz support | Adapter, driver, and capture tool must all tune to the frequencies | `iw phy` lists them; `--band a` in Aircrack-ng covers 5 GHz only |
| Monitor mode | Adapter + driver support monitor mode | Stock Android cannot do arbitrary 802.11 capture |
| Location | GNSS when geolocation matters | Kismet wardrive writes entries only with a GPS fix |
| Storage | Raw PCAPNG/KismetDB retained untouched | Analyze copies; keep provenance back to source frame |
| Authorization | Written scope: bands, times, active probes, map uploads | Active steps alter the environment and may disrupt users |

1. Verify every PHY's frequencies, monitor-mode combinations, and capabilities.

```bash
# Show the frequencies, monitor-mode combinations and capabilities exposed by every PHY.
iw phy

# Show the regulatory domain and the restrictions currently applied by Linux.
iw reg get
```

2. Record the survey contract before collecting: physical boundary, UTC start/end, sensor position, radio/antenna model, channel plan, and a per-observation flag for passive vs. induced.
3. Assign one radio per band so no single hopping process covers everything; a PHY tunes to one channel at a time.
4. Plan the output: geolocated AP inventory, raw 802.11 evidence, or both. A phone scan gives AP summaries but not arbitrary management/EAPOL/client frames.
5. Preserve raw capture. Minimum per-observation retention: timestamp, sensor, frequency, signal, BSSID/station address, capture filename.

## Passive-Only Inventory

**When to use:** Default posture for discovery. Use until the passive inventory produces a scoped target list; the receiver only records frames already on the air.

1. Create the monitor interfaces and confirm each one lands on its assigned band.
2. Survey each band with its own process and distinct output name.
3. Leave clients, EAPOL, and hidden-SSID discovery to naturally occurring traffic; do not transmit probes.
4. Record every conclusion against the exact frame it came from.

```bash
# Survey 2.4 GHz with one dedicated monitor interface and preserve packet, CSV and GPS output.
sudo airodump-ng wlan24mon --band bg --manufacturer --wps --gpsd \
--write survey-24 --output-format pcap,csv,gps

# Survey 5 GHz independently so 2.4 GHz hopping cannot steal observation time.
sudo airodump-ng wlan5mon --band a --manufacturer --wps --gpsd \
--write survey-5 --output-format pcap,csv,gps
```

### Channel coverage and blind spots

**When to use:** When justifying completeness of a survey, or deciding whether a missing AP/client is really absent.

1. Keep one radio fixed on the target's primary channel during targeted work; other radios keep hopping.
2. Assign each source a channel list derived from its own PHY's legal channels, or split the hop list between sources.
3. Expect directed probes, associations, PMKIDs, and four-way handshakes to be missed while the radio is elsewhere.
4. Report gaps as "not observed under channel plan X, time window Y", never as "absent".

```bash
# Start Kismet with three independent radios; confirm their actual band/channel assignments in the web UI.
sudo kismet -c wlan0:name=radio0 -c wlan1:name=radio1 -c wlan2:name=radio2

# Fix one source on channel 36 while a second source continues the surrounding survey.
sudo kismet -c 'wlan0:name=target,channel_hop=false,channel=36' \
-c wlan1:name=survey
```

## BSS / AP Profile Extraction

**When to use:** For every observed BSSID, to classify security and capabilities from raw information elements instead of a scanner's label.

1. Treat SSID as the logical name, BSSID as one BSS (one radio/profile). Multiple BSSIDs may share an SSID; one AP may expose multiple transmitted/non-transmitted profiles; Wi-Fi 7 MLD groups affiliated links. Preserve all identifiers separately — count neither SSIDs nor BSSIDs as "physical APs".
2. Capture per-BSSID fields in six groups:

| Group | Fields | Why |
|---|---|---|
| Identity | BSSID, raw SSID bytes, hidden/empty flag, transmitter address, OUI/vendor, MBSSID profile, MLD/link IDs | Separates logical name from implementing radios/profiles |
| RF evidence | first/last seen, sensor/GPS, frequency, primary channel, advertised width, RSSI, noise, PHY generations, country info | Shows where/whether the sensor could cover it |
| Security | Privacy bit, WPA vendor IE, RSN version, group/pairwise ciphers, AKM suites, PMF capable/required, transition modes, PMKIDs observed in real exchanges | Classification without a simplified tool label |
| Provisioning | WPS presence, registrar state, config methods, DPP/bootstrap | Enrollment surfaces separate from the data cipher |
| Mobility/discovery | 802.11r mobility domain, 802.11k/11v, neighbor/RNR, Passpoint/802.11u, mesh, channel-switch info | Explains roaming and cross-band discovery |
| Fingerprint/capacity | beacon interval/TSF, supported rates, HT/VHT/HE/EHT caps, spatial streams, WMM/QoS, BSS load, vendor IEs | Device differentiation and capability inconsistencies |

3. Classify from raw IEs:

| Passive advertisement | Classification |
|---|---|
| Privacy bit clear, no RSN/WPA element | Open (OPN) |
| Privacy bit set, no WPA/RSN suite | Probable legacy WEP — verify the original frame |
| WPA vendor element | WPA1 — retain advertised TKIP/CCMP and auth suites |
| RSN with PSK AKM | WPA2-Personal |
| RSN with 802.1X AKM | WPA2-Enterprise or WPA3-Enterprise — record exact AKM, cipher, PMF policy |
| RSN with 802.1X Suite B-192 AKM (`00-0F-AC:12`) | WPA3-Enterprise 192-bit — verify GCMP-256, BIP-GMAC-256, PMF |
| RSN with SAE AKM | WPA3-Personal; SAE+PSK simultaneously ⇒ transition mode |
| RSN with OWE AKM | Enhanced Open (OWE) — correlate paired open transition BSS separately |
| WPS vendor element | WPS advertised in addition to the network's actual WPA/WPA2 security |

4. Track PMF as two fields: capable and required. Capable-only BSS may still accept a non-PMF association in some configurations; required PMF changes which management-frame attacks should succeed.

## Hidden SSID Resolution

**When to use:** Only when a hidden BSS must be identified, the AP is authorized, and passive waiting has failed.

1. First exhaust passive routes: the SSID appears in a client's directed probe or in an association exchange with that BSSID. Correlate those frames and update the profile while retaining the original empty-SSID beacon evidence.
2. If no client connects during the window, derive a short candidate list from the assessment's known naming pattern. Exhaustive guessing over the 32-byte SSID space is impractical.
3. Confirm the candidate against the specific BSSID at a low packet rate; the monitor interface must already be tuned to the AP's channel.
4. Treat an unanswered candidate as inconclusive, not proof the AP is absent.
5. Keep a second radio capturing the target channel so sent probes and AP responses can be verified independently.

```bash
# Confirm this candidate SSID against one authorized hidden AP at a low packet rate.
sudo mdk4 wlan0mon p -t 00:11:22:33:44:55 -e 'candidate-ssid' -s 2

# Try a short, assessment-specific list of SSIDs against that same BSSID.
sudo mdk4 wlan0mon p -t 00:11:22:33:44:55 -f candidate-ssids.txt -s 2
```

## Client Enumeration

**When to use:** To map which devices search for which networks and to build association history from frames.

1. Capture broadcast probes (no SSID), directed probes (SSID present), and association traffic (station↔BSSID link plus station rates/capabilities).
2. Record per station: transmitter address, locally administered / randomized flag, timestamps, frequency, RSSI, requested SSID bytes, associated BSSID when known, management-frame capabilities, source frame.
3. Use probe sets, timing, and capability combinations as a probabilistic fingerprint across MAC randomization — treat as privacy-sensitive correlation, not identity proof.
4. Expect gaps: modern clients prefer passive scanning, use wildcard probes, randomize before association. EAP-TLS 1.3 encrypts more of the handshake than older deployments, so no visible identity or certificate does not mean no saved profile or no Enterprise network.

```bash
# List client probe requests, including wildcard and directed SSID requests.
tshark -r survey.pcapng \
-Y 'wlan.fc.type_subtype == 4' \
-T fields -E header=y -E separator=, -E quote=d \
-e frame.time_epoch -e radiotap.channel.freq -e radiotap.dbm_antsignal \
-e wlan.ta -e wlan.ssid
```

## Fixed-Channel Target Capture

**When to use:** When a broad survey will not preserve a complete association or handshake; pin a radio to the target's primary channel and BSSID.

```bash
# Keep one authorized target capture fixed on its primary channel and BSSID.
sudo airodump-ng wlan0mon --channel 36 --bssid 00:11:22:33:44:55 \
--write target --output-format pcap,csv
```

## Frame-Level Verification with tshark

**When to use:** To convert a database or scanner claim into a citable frame, and to repeat the same extraction across many captures.

1. Read radiotap fields as what the capture radio observed; read `wlan.*` as the 802.11 frame itself.
2. Confirm dissector field names in the installed build before scripting (names evolve, values repeat).

```bash
# Verify the exact WLAN and radiotap field names exposed by this tshark build.
tshark -G fields | rg 'wlan\.(ssid|bssid|rsn)|radiotap\.(channel|dbm_antsignal)'

# List AP advertisements with their time, frequency, signal, BSSID and SSID.
tshark -r survey.pcapng \
-Y 'wlan.fc.type_subtype == 8 || wlan.fc.type_subtype == 5' \
-T fields -E header=y -E separator=, -E quote=d \
-e frame.time_epoch -e radiotap.channel.freq -e radiotap.dbm_antsignal \
-e wlan.bssid -e wlan.ssid

# Extract RSN AKMs, ciphers and PMF capability bits from AP advertisements.
tshark -r survey.pcapng \
-Y 'wlan.fc.type_subtype == 8 || wlan.fc.type_subtype == 5' \
-T fields -E header=y -E separator=, -E quote=d \
-e wlan.bssid -e wlan.ssid -e wlan.rsn.akms.type -e wlan.rsn.pcs.type \
-e wlan.rsn.gcs.type -e wlan.rsn.capabilities.mfpc \
-e wlan.rsn.capabilities.mfpr
```

## Correlation with wifi_db

**When to use:** When dozens of capture files must become one inventory (APs, clients, probes, associations, handshakes, Enterprise identities/certs, WPA/RSN, WPS, PMF, roaming).

1. Import supported Aircrack-ng CSV/PCAP files into SQLite; the parser also records EAP identities/methods, EAP-MD5 challenge-response pairs, WPS configuration, probe fingerprints, and locally administered MAC flags.
2. Check `.tables` before automating queries — view and column names change between releases.
3. Use the DB to surface inconsistencies (same SSID advertising different AKMs or PMF policies), then verify the decisive frames in Wireshark.
4. Every DB conclusion must point back to the original capture. The DB does not prove a client accepted an observed certificate, nor that a probe MAC belongs to one person.

```bash
# Import the supported Aircrack-ng files under a capture directory into SQLite.
python3 wifi_db.py -d survey.sqlite /path/to/captures

# Inspect the tables and views provided by the checked-out wifi_db version.
sqlite3 survey.sqlite '.tables'

# Review the high-level AP summary generated by wifi_db.
sqlite3 -header -column survey.sqlite 'SELECT * FROM SummaryAP;'

# Review raw security suites and PMF information per observed AP.
sqlite3 -header -column survey.sqlite 'SELECT * FROM SecurityAP;'

# Correlate client probes with the AP relationships observed in the captures.
sqlite3 -header -column survey.sqlite 'SELECT * FROM ProbeClientsConnected;'

# Review advertised 802.11r/k/v, Multiple-BSSID and channel-switch capabilities.
sqlite3 -header -column survey.sqlite 'SELECT * FROM CapabilitiesAP;'

# Review EAP certificate metadata tied to the observed AP and client.
sqlite3 -header -column survey.sqlite 'SELECT * FROM CertificateAP;'
```

## KismetDB Export

**When to use:** To extract packet-level evidence from a Kismet database for Wireshark/tshark; PCAPNG preserves multiple capture interfaces better than classic PCAP.

```bash
# Export the packet evidence from a KismetDB log to PCAPNG for Wireshark/tshark.
kismetdb_to_pcap --in survey.kismet --out survey.pcapng
```

## Active Follow-Up Routing

**When to use:** After passive recon yields a scoped target list and active validation is authorized. Execute these in their dedicated workflows, not here.

| Follow-up | What it adds | Workflow to use |
|---|---|---|
| PMKID / four-way handshake capture | Password-verification material for authorized WPA2-PSK audit | WPA2-Personal (PSK) |
| Directed deauth/reassociation | Tests management-frame protection; prompts scoped client to reconnect | Wi-Fi DoS and Management-Frame Attacks; WPA2-Personal (PSK) |
| Evil twin, KARMA, MANA, known beacons, Enterprise rogue AP | Tests whether clients choose and trust attacker-controlled BSS/auth server | Evil Twin, Rogue AP and Client Association Attacks |
| WPS enrollment testing | Validates PIN, Pixie Dust, PBC, registrar weaknesses | Wi-Fi Protected Setup |
| Enterprise/EAP method validation | Determines real EAP method, identity exposure, server-cert behavior | WPA-Enterprise and 802.1X; EAP Methods and Attacks |
| ANQP, Passpoint, roaming, ranging, modern discovery queries | Collects non-broadcast information | Passpoint / Hotspot 2.0 / OpenRoaming; Modern Wi-Fi (Roaming, 6 GHz, MLO) |

## Wardriving Collection

**When to use:** For a moving, GPS-correlated survey where the deliverable is a map rather than frame evidence. Wardriving = recording broadcast scans plus location; it does not imply attacking discovered networks.

1. Decide before collection whether BSSIDs, SSIDs, and coordinates may be published; obtain permission where required; avoid interacting with third-party networks.
2. For AP geolocation, use Kismet's wardrive overlay: reduced processing, WigleCSV logging, client and handshake tracking disabled. This is inappropriate when client/EAPOL/packet evidence is also required — run normal Kismet logging with GPS and convert afterward.
3. On Android, the WiGLE Wardriving app collects geolocated Wi-Fi/Bluetooth/cellular scan summaries via Android scan APIs; it does not provide arbitrary 802.11 monitor capture. Use a Nexmon/external-radio setup when raw management/client frames are required.

```bash
# Start an AP-focused Kismet wardrive with GPS and the selected capture radios.
sudo kismet -t authorized-survey --override wardrive \
-c wlan0:name=radio0 -c wlan1:name=radio1

# Convert a normal GPS-enabled KismetDB log into a WiGLE-compatible CSV.
kismetdb_to_wiglecsv --in authorized-survey.kismet \
--out authorized-survey-wigle.csv
```

## Map Upload and Review

**When to use:** Before publishing any community-map contribution.

1. Open the CSV and verify timestamps and GPS coordinates are valid, the route is intended for disclosure, and no out-of-scope observations remain.
2. Keep PCAPNG and KismetDB private — community maps need summarized observations, not third-party packet contents.
3. WiGLE: create an account, upload the generated WigleCSV via the upload page or the Android app's direct upload, then review the resulting transaction.
4. OpenWardrive accepts WiGLE v1.6 CSV and publishes contributed records under open-data terms. Prefer a private KML/GeoJSON layer or self-hosted DB when policy forbids public BSSID/SSID/coordinate disclosure.
5. Remember a plotted point is an observation or location estimate derived from sensor positions and signal — not proof of the AP's exact physical location.

## Reporting

**When to use:** When converting raw observations into a defensible deliverable.

1. Normalize the inventory per BSSID/profile; keep client observations separate.
2. Do not collapse every AP sharing an SSID into one row (radio, security, roaming policy may differ); do not describe every MBSSID profile or MLO link as a separate physical device unless evidence supports it.
3. AP record fields: logical SSID and raw value; BSSID/profile/MLD identifiers; first and last observation; sensor and location; frequency/channel/width; signal observations; advertised AKMs and ciphers; PMF/WPS/provisioning state; roaming/discovery capabilities; pointer to the source frame.
4. Client record fields: observed/randomized address; probes; associations; capabilities; correlation confidence; source frame.
5. End the report with the channel plan and blind spots so "not observed" is not misread as "not present".

## Assessment Checklist

- [ ] Physical scope, collection times, permitted active probes, and map-upload authorization defined.
- [ ] Every permitted 2.4/5/6 GHz channel and width covered; gaps from DFS, dwell time, unsupported bands recorded.
- [ ] Per AP: BSSID/ESSID, hidden status, channel/width, signal, PHY, AKM/ciphers, PMF, WPS, vendor IEs, observed clients.
- [ ] Per client: directed probes, association history from frames, capabilities, randomized/stable identifiers, privacy-sensitive identities.
- [ ] Hidden SSIDs resolved only from legitimate probe/association traffic or bounded active validation, with the proving frame retained.
- [ ] Coverage beyond the intended physical boundary measured; SSID names checked for organization/location/purpose disclosure.
- [ ] Multi-radio captures correlated with synchronized clocks, GPS/location, antenna, sensor identity.
- [ ] Raw PCAP/PCAPNG preserved before parsing; DB/CSV output validated against representative original frames.
- [ ] Passive findings separated from active follow-up (deauth, handshake/PMKID capture, evil twin), each linked to its dedicated page.
- [ ] Report states coverage confidence, unseen channels/areas, duplicate/rogue candidates, and exact evidence for every security classification.
