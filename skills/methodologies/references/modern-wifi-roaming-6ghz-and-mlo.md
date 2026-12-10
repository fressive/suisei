# Modern Wi‑Fi Field Playbook: Roaming, 6 GHz, and Multi‑Link Operation

## Scope and preconditions

| Item | Requirement | Why it matters |
|---|---|---|
| Adapter | 6 GHz capable chipset (iwlwifi‑AX/AX200+, ath11k/ath12k, mt7921/7922, MediaTek, or mac80211_hwsim for lab) | Without band 6 support you cannot validate RNR, 1200 MHz bonding, or MLD discovery |
| Kernel | ≥ 5.15 with `CONFIG_MAC80211_MESH`/`cfg80211` band 6 support; 6.1+ recommended | Earlier kernels drop 6 GHz beacons or mis‑report channels |
| iproute2 | ≥ 5.15 (`iw` shows `Band 6`) | Needed to set6 GHz channel/width and read regulatory data |
| hostapd | ≥ 2.9 | 6 GHz SAE, PMF enforcement, MLD (802.11be) support |
| wpa_supplicant | ≥ 2.9 (2.10+ for MLD) | FT, SAE, per‑link MLD scanning |
| wpa_supplicant | ≥ 2.7 | FT‑SAE (`FT-SAE` AKM) |
| Capture | `tshark` ≥ 4.0, `tcpdump` | RSN/FT/MLD element decoding |
| Access | Explicit written authorization covering all BSSIDs, bands, and client MAC prefixes | Required for any deauth/roaming‑loop/DoS validation |
| Radio budget | Keep injection power at minimum; isolate test client from production SSIDs | 6 GHz is short‑range; indoor5 GHz leakage is minimal |

Non‑negotiable safety note: PMF‑protected clients will silently refuse to deauthenticate; deauth tests must be run against non‑PMF or transition‑mode BSSIDs unless the client explicitly tolerates the attempt.

---

## Build a controlled 6 GHz / FT / MLD lab

**When to use:** Before testing a production WLAN, establish a baseline where you control every BSSID, mobility domain, and security mode.

1. Load a virtual radio set (three bands, one 6 GHz radio):

```bash
sudo modprobe mac80211_hwsim radios=3
sudo iw phy phy0 set channel 36160MHz HT40+
iw phy phy0 info | grep -A4 'Band 6'
```

2. Start an AP with WPA3‑SAE on a 6 GHz channel, PMF required:

```
# /etc/hostapd/hostapd-6g.conf
interface=wlan0
driver=nl80211
hw_mode=ieee80211ax
country_code=US
ieee80211ax=1
ieee80211d=1
ieee80211h=1
he_oper_chwidth=2
he_oper_centr_freq_seg0_idx=37
channel=37
beacon_int=100
ssid=LAB-6G
wpa=2
wpa_key_mgmt=SAE
rsn_pairwise=CCMP
sae_require=1
sae_pwe=2
ieee80211w=2
wpa_psk_file=/etc/hostapd/sae.pass
```

```bash
sudo hostapd -t /etc/hostapd/hostapd-6g.conf   # syntax check
sudo hostapd /etc/hostapd/hostapd-6g.conf &
```

3. Start a second AP on 5 GHz with FT enabled and the same mobility domain:

```
# /etc/hostapd/hostapd-ft.conf
interface=wlan1
driver=nl80211
hw_mode=ieee80211
country_code=US
channel=36
ssid=LAB-ROAM
wpa=2
wpa_key_mgmt=FT-PSK
rsn_pairwise=CCMP
ieee80211r=1
mobility_domain=a1b2
ft_over_ds=1
ft_psk_generate_local=1
nas_identifier=lab.example
r0kh=02:00:00:00:00:00 *02:00:00:00:00:01 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00
r1kh=02:00:00:00:00:00 * 02:00:00:00:00:01 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00
ieee80211w=1
```

4. Join from a client, then confirm the negotiated state:

```bash
sudo wpa_supplicant -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf -d &
sudo wpa_cli -i wlan0 status
sudo wpa_cli -i wlan0 list_networks
```

5. Confirm the FT/SAE/PMF bits are actually on the wire, not just in the config:

```bash
sudo tcpdump -i wlan0 -e -w /tmp/lab.pcap 'wlan' &
tshark -r /tmp/lab.pcap -Y 'wlan.fc.type_subtype == 0x000b' \
  -T fields -e wlan.bssid -e wlan.ssid -e wlan.rsn.akms.type \
  -e wlan.rsn.capabilities.mfpr -e wlan.rsn.capabilities.mfpc -e wlan_mde?2>/dev/null
tshark -G fields | grep -iE 'rsn\.akms|mfpr|fti|mde|mle|per.link'
```

---

## Map the multi‑band BSSID topology

**When to use:** First action of any WLAN assessment; a single strong BSSID hides transition and legacy paths that break the security model.

1. Collect every BSSID per band, with security and FT/MD information:

```bash
for i in wlan0 wlan1 wlan2; do
  sudo iw dev $i scan | sed -n '/^BSS /,/^$/p'
done | tee /tmp/all-bss.txt
```

2. Extract a normalized per‑BSS record:

```bash
awk '/^BSS /{bssid=$2} /freq:/{f=$2} /SSID:/{ssid=$0} /MMD IE/{mmd=1} /FT /{ft=1} END{}' /tmp/all-bss.txt
```

3. Extract SSID/frequency/signal and flag inconsistencies:

```bash
grep -E '^BSS |freq:|SSID:|signal:|MMD IE|FT ' /tmp/all-bss.txt \
  | awk '/^BSS/{b=$2} /freq:/{f=$2} /SSID:/{s=$2} /MMD IE/{print b, f, s, "FT/MD"}'
```

4. Build the comparison table (record the frequency set per SSID):

| Field | Source | Failure signal |
|---|---|---|
| Band coverage (2.4/5/6) | `iw` scan `freq:` | SSID missing on 6 GHz while clients expect 6 GHz |
| Security per band | `wlan.rsn.akms.type` | WPA3 on 6 GHz but WPA2 on 2.4 GHz for the same SSID |
| PMF per BSSID | `wlan.rsn.capabilities.mfpr/mfpc` | `mfpr=0` on any BSSID of a WPA3 SSID |
| Mobility domain / MDIE | MMD IE presence + `fti_domain`/`fti_snonce` | MDIE present on some BSSIDs only |
| Neighbor reports | RNR element / 802.11k | 6 GHz BSSID without RNR |

5. Confirm client band preference and scan behavior:

```bash
sudo iw dev wlan0 linksudo iw dev wlan0 scan freq 5955 | grep -E 'BSS |freq:|SSID:'
```

---

## Identify 6 GHz discovery and regulatory exposure

**When to use:** 6 GHz clients scan and roam differently from 5 GHz; validate RNR, channel bonding limits, and country‑code enforcement before blaming a client for slow roaming.

1. Confirm the radio exposes band 6 and the regulatory domain:

```bash
iw phy phy0 info | sed -n '/Band 5/,/Band 6/p'
iw reg get
sudo iw reg set $(iw reg get | awk -F'[:= ]+' '/country/{print $3; exit}')
```

2. Verify a 6 GHz AP actually advertises RNR and usable channels:

```bash
sudo iw dev wlan1 scan | grep -E 'BSS |freq:|SSID:|160 MHz|beacon interval|signal:'
tshark -r /tmp/lab.pcap -Y 'wlan.rn_rnr_present == 1 || wlan.rnr' -T fields -e wlan.ssid -e wlan.rnr
```

3. Test whether a client can reach a 6 GHz BSSID while scanning only a narrow slice of the band (the "narrow scan" failure mode):

```bash
sudo iw dev wlan0 scan freq 5955 | grep -c '^BSS '
sudo iw dev wlan0 scan | grep -c '^BSS '
```

4. Check for PSDA/RLBR (power‑spectral‑density and received‑link‑budget rules) artifacts: a client that leaves the network immediately after association on 6 GHz usually indicates RLBR admission control, not a key failure:

```bash
sudo wpa_cli -i wlan0 status | grep -E 'ssid|freq|bssid|reason'
sudo wpa_cli -i wlan0 event
```

5. Attempt an out‑of‑country 6 GHz channel to confirm the AP refuses illegal channel/width combinations:

```bash
sudo iw dev wlan1 set channel 37 160MHz
sudo iw dev wlan1 set channel 2 80MHz
```

6. Record per‑BSSID channel plan and confirm no6 GHz BSSID advertises a non‑US/EU legal power level in its country IE.

---

## Validate PMF enforcement and downgrade resistance

**When to use:** Whenever an SSID claims WPA3 or "WPA3‑WPA2 transition mode"; the goal is to prove the PMF requirement cannot be bypassed by steering a client to a weaker BSSID.

1. Determine the PMF requirement of every BSSID advertising the SSID:

```bash
tshark -r /tmp/assoc.pcap -Y 'wlan.fc.type_subtype == 0x000b' \
  -T fields -e wlan.bssid -e wlan.rsn.akms.type \
  -e wlan.rsn.capabilities.mfpr -e wlan.rsn.capabilities.mfpc
```

2. Confirm the group management cipher suite is present (PMF indicates A‑KM suite + GTK suite):

```bash
tshark -r /tmp/assoc.pcap -T fields -e wlan.bssid -e wlan.rsn.akms.type -e wlan.rsn.pairwise.akms.type 2>/dev/null
tshark -G fields | grep -iE 'group.*cipher|gtk.*cipher'
```

3. Verify the client refuses a non‑PMF association against a PMF‑required BSSID: associate a PMF‑incapable client (or disable PMF in the supplicant) and confirm the AP rejects the attempt rather than negotiating it.

```bash
# client without PMF
sudo wpa_supplicant -i wlan2 -c /tmp/no-pmf.conf -d &
```

```
network={
 ssid="LAB-ROAM"
 key_mgmt=WPA-PSK
 psk="labpass"
 ieee80211w=0
}
```

4. Attempt a steering downgrade: force the client to reassociate to a WPA2‑PSK BSSID of the same SSID and observe whether the client accepts a non‑PMF network while PMF‑capable.

```bash
sudo wpa_cli -i wlan0 reassociate
sudo wpa_cli -i wlan0 status | grep -E 'ssid|bssid|group_cipher|rsn'
```

5. Record the result matrix (PMF required / optional / absent × band) — any cell where a WPA3 SSID permits an unprotected management frame path is a finding.

---

## Assess Fast Transition (802.11r) key handling and mobility‑domain consistency

**When to use:** When clients roam between controllers/BSSIDs and you need to know whether keys are derived in the clear, reused across links, or silently downgraded to a non‑FT path.

1. Identify FT‑enabled BSSIDs and their mobility domains from MMD IEs:

```bash
sudo iw dev wlan0 scan | grep -E '^BSS |MMD IE|FT ' -A3
tshark -r /tmp/roam.pcap -Y 'wlan_mgt_fixed.fti' -T fields -e wlan.bssid -e wlan.fixed.auth.alg
tshark -G fields | grep -i 'fti\|mobility'
```

2. Confirm the same mobility domain ID (`mobility_domain`) and FT key hierarchy (`r0kh`/`r1kh`) across all BSSIDs of one roaming domain. Any mismatch means the client falls back to full reauthentication and re‑derives keys.

3. Determine FT over‑DS vs FT over‑air: in FT over‑DS, the current AP performs the auth exchange with the target AP and only the derived PTK crosses the air; in FT over‑air, the ANonce/SNonce exchange is on the air.

```bash
tshark -r /tmp/roam.pcap -Y 'wlan.fc.type_subtype == 0x000c' -T fields -e wlan.bssid -e wlan.fixed.auth.alg -e wlan.fixed.auth_seq
tshark -r /tmp/roam.pcap -Y 'wlan.fc.type_subtype == 0x000b && wlan.fixed.auth.alg == 0x0006' -V | less
```

4. Verify no FT transition re‑uses a key across different security domains: capture two consecutive transitions and compare the PMKID list and derived PTK material.

```bash
tshark -r /tmp/roam.pcap -T fields -e wlan.pmkid -e wlan.bssid -e wlan.sa | sort -u
```

5. Verify that FT transition frames are protected once PMF is enabled, and that unauthenticated FT IEs are rejected by the target AP (roaming‑to‑rogue‑AP vector):

```bash
# craft an FT authentication attempt carrying an MDIE with a foreign R0KH
sudo python3 - <<'PY'
print("build FT auth frame with MDIE/R0KH from attacker AP")
PY
```

6. Check key rotation: after FT, the GTK and PTK must be fresh; a repeated PTK across two transitions indicates key‑reuse.

---

## Test neighbor reporting (802.11k) and BTM (802.11v)

**When to use:** To determine whether the client can be steered, whether the controller supplies accurate neighbor lists, and whether an attacker can inject a rogue neighbor.

1. Query the client for its cached neighbor report:

```bash
sudo wpa_cli -i wlan0 status | grep -E 'bssid|freq'
sudo wpa_cli -i wlan0 <command> dump
sudo iw dev wlan0 scan | grep -A4 'MMD IE'
```

2. Capture the controller's radio measurement request frames (802.11k) and decode the Neighbor Report elements:

```bash
sudo tcpdump -i wlan0 -w /tmp/rmr.pcap 'ether proto 0x888e'
tshark -r /tmp/rmr.pcap -Y 'wlan.fc.type_subtype == 0x0004' -T fields \
  -e wlan.bssid -e wlan_mgt.measurement.request.subelement.idtshark -r /tmp/rmr.pcap -Y 'wlan_mgt.neighbor_report' -T fields \
  -e wlan.bssid -e wlan_mgt.neighbor_report.bssid -e wlan_mgt.neighbor_report.operating_class -e wlan_mgt.neighbor_report.channel_num -e wlan_mgt.neighbor_report.bssid_information
```

3. Correlate reported neighbors against the true BSSID inventory; a mismatch (wrong channel, wrong BSSID, missing band) is a neighbor‑list accuracy finding.

4. Confirm the client honors BTM (802.11v) requests. Trigger a legitimate BTM from a controlled AP and watch for the client leaving:

```bash
sudo hostapd_cli -i wlan1 bss_transition_request 0 10 100 1
# request_count=0, request_mode=1 (essential), reason_code=100, disassoc_imminent=1
```

5. Verify that a BTM request cannot be used as a downgrade lever: a client that leaves the WPA3 BSSID and lands on a WPA2 BSSID of the same SSID has no protection, since BTM frames are only authenticated when PMF is on.

---

## Validate Multi‑Link Device (MLD) advertisement and per‑link parity

**When to use:** On 802.11be/MLD networks, where one logical device owns several affiliated links and security can differ per link.

1. Enumerate affiliated links advertised in beacons/probe responses (Multi‑Link Element, per‑link elements, per‑link SSID/security):

```bash
sudo iw dev wlan0 scan | sed -n '/^BSS /,/^$/p' | grep -E '^BSS |SSID:|freq:|link|MLD'
tshark -r /tmp/mld.pcap -T fields -e wlan.bssid -e wlan.ssid -e wlan.fixed.mld \
  -e wlan.rsn.akms.type -e wlan.mgt.fixed.mld 2>/dev/null
tshark -G fields | grep -iE 'mld|multi.link|per.link'
```

2. Confirm all links of one MLD advertise identical security parameters: AKM suite, pairwise/group ciphers, PMF requirement, and FT/mobility domain.

| Field | Compare across links | Failure signal |
|---|---|---|
| AKM (SAE / FT‑SAE / PSK) | `wlan.rsn.akms.type` | One link SAE, another PSK |
| Pairwise/group cipher | `wlan.rsn.*cipher*` | CCMP on one link, TKIP on another |
| PMF requirement | `mfpr`/`mfpc` | `mfpr=1` on 5 GHz, `0` on 6 GHz |
| FT MDIE / mobility domain | MMD IE | Different mobility domain per link |
| RNR / channel list | RNR element | Link advertised on a channel it cannot serve |

3. Detect MLD MAC‑address behavior: identify the MLD MAC versus per‑link MACs and whether the client keeps a stable identifier across links (privacy regression).

```bash
sudo iw dev wlan0 scan | grep -E 'MMD|MAC'
tshark -r /tmp/mld.pcap -Y 'wlan.fc.type_subtype == 0x0008' -T fields -e wlan.addr1 -e wlan.addr2 -e wlan.mgt.fixed.mac
```

4. Test STR vs NSTR behavior: an NSTR client cannot transmit on two links simultaneously; validate that the AP/controller does not expect simultaneous multi‑link transmission (a common cause of "connected but no traffic" during transitions).

5. Test link failure resilience: force the primary link down (radio off) and confirm the client shifts to the secondary link without re‑exposing a weaker security posture.

```bash
sudo ip link set wlan1 down
sudo wpa_cli -i wlan0 status
```

6. Test MLD probe request flooding/fragment handling: send oversized Multi‑Link Elements or malformed per‑link elements toward the AP and measure CPU/frame‑drop impact. Authorize this explicitly and keep burst size small.

```bash
sudo timeout 10 tshark -i wlan0 -w /tmp/mld_stress.pcap 'wlan' 2>/dev/null
```

---

## Detect and defeat cross‑band rogue / evil‑twin exposure

**When to use:** Attacker APs in 2.4/5 GHz are invisible to a 6 GHz‑only client (or vice versa); a "secure" WLAN is compromised if any band of the SSID accepts the rogue.

1. Enumerate the same SSID across all bands and compare BSSID/security consistency:

```bash
for f in 2412 5180 5955; do
  echo "== $f"; sudo iw dev wlan0 scan freq $f | grep -E '^BSS |SSID:|RSN|WPA|SAE'
done
```

2. Match rogue candidates by SSID plus security advertisement mismatch:

```bash
tshark -r /tmp/all.pcap -Y 'wlan.ssid == "LAB-ROAM"' -T fields \
  -e wlan.bssid -e wlan.freq -e wlan.rsn.akms.type -e wlan.rsn.capabilities.mfpr | sort -u
```

3. Verify whether the client prefers the rogue when it offers stronger signals or a weaker cipher, and whether 802.11k neighbor reports leak the rogue (a controller advertising an attacker BSSID is a monitoring finding).

4. Confirm PMF blocks management‑frame injection on the strong path but leaves the rogue path unprotected (mixed‑mode BSSIDs).

```bash
sudo airmon-ng start wlan0
sudo airodump-ng -w rogue.pcap --bssid <ROGUE_BSSID> wlan0mon
```

---

## Test forced‑roaming / deauthentication and roaming‑loop resilience

**When to use:** To establish whether the client's roaming behavior can be manipulated into a persistent disconnect, an authentication loop, or a downgrade. Keep the scope to one client MAC and short bursts.

1. Confirm client identity and PMF tolerance:

```bash
sudo wpa_cli -i wlan0 status | grep -E 'bssid|ssid'
```

2. Send a single deauthentication to the current AP and observe whether the client reconnects to the intended BSSID or to an unintended one:

```bash
sudo airodump-ng -a10 -c 3 -b <TARGET_BSSID> --ignore-negative-one wlan0mon
```

3. Repeat against a PMF‑protected BSSID and record that the attempt is dropped (SA Query / PMF protected deauth), documenting that the mitigation holds for management frames.

4. Induce a roaming loop by alternately deauthenticating the client from the two BSSIDs of the same mobility domain; measure reconnection time and whether the client settles on the intended AP.

```bash
for i in $(seq 1 6); do
  sudo airodump-ng -a 5 -c 2 -b <AP_A_BSSID> wlan0mon
  sudo airodump-ng -a 5 -c 2 -b <AP_B_BSSID> wlan0mon
done
```

5. Verify controller‑side protections: sticky‑client/PMK‑caching behavior, 802.11k neighbor reports refreshed after the loop, and BTM toward the correct band.

6. Check for state exhaustion: count how many transitions the controller tolerates before the client is parked or requires full reauthentication.

---

## Validate WPA3‑SAE transition‑mode downgrade paths

**When to use:** On "WPA3/WPA2 mixed" SSIDs, to confirm the WPA2 path is either eliminated or explicitly acceptable, and that PMF is not silently dropped during the transition.

1. Enumerate AKM suites per BSSID of the transition SSID:

```bash
tshark -r /tmp/mixed.pcap -Y 'wlan.fc.type_subtype == 0x0008' -T fields \
  -e wlan.bssid -e wlan.rsn.akms.type -e wlan.rsn.capabilities.mfpr```

2. Confirm which suite a client actually selects after a forced reassociation, and whether a WPA2‑PSK BSSID can capture a full4‑way handshake from a WPA3‑capable client (downgrade success).

```bash
sudo airodump-ng -w mixed.pcap --bssid <WPA2_BSSID> wlan0mon
tshark -r mixed.pcap -Y 'eapol.type == 2' -T fields -e wlan.addr1 -e wlan.addr2
```

3. Verify that the WPA3 BSSID never issues a non‑PMF management frame to the client and that the client's PMF session is negotiated as required.

4. Verify SAE anti‑clogging: flooding the SAE commit‑exchange on the6 GHz BSSID is the classic DoS against transition networks. Authorize explicitly, cap the rate, and measure recovery.

```bash
sudo airodump-ng --bssid <SAE_BSSID> -w sae.pcap wlan0mon
```

---

## Verify client‑side privacy across bands and links

**When to use:** When the assessment covers whether client identity is correlatable across bands, links, and reconnects.

1. Record MACs seen per band for the same client:

```bash
tshark -r /tmp/roam.pcap -T fields -e wlan.addr1 -e wlan.addr2 -e wlan.freq | sort -u
```

2. Confirm randomization per MLD link (distinct link MACs under one MLD MAC) and that the MLD MAC itself rotates per association.

3. Check for stable identifiers leaking in the frame body: sequence counters, TID patterns, power‑save behavior, probe request IE ordering, and vendor‑specific IEs.

```bash
tshark -r /tmp/roam.pcap -Y 'wlan.fc.type_subtype == 0x0004' -T fields -e wlan.mgt.fixed.seq_num -e wlan.sa -e wlan.vendor.specific
```

4. Verify the client's scan pattern does not expose a stable fingerprint (same probe request IE ordering and same SSID list on every scan).

```bash
tshark -r /tmp/roam.pcap -Y 'wlan.fc.type_subtype == 0x0004' -x | head -80
```

---

## Capture, evidence, and reporting

**When to use:** Every technique above; keep artifacts reproducible.

1. Always capture with the AP's BSSID, band, and client MAC in the filename.

```bash
sudo tcpdump -i wlan0 -e -s 0 -w "/tmp/$(date +%F)_${SSID}_${BSSID}_${CLIENT_MAC}.pcap" 'wlan or wlan'
```

2. Extract a structured evidence sheet per test:

```bash
tshark -r /tmp/ev.pcap -T fields \
  -e wlan.bssid -e wlan.freq -e wlan.ssid -e wlan.rsn.akms.type \
  -e wlan.rsn.capabilities.mfpr -e wlan.fixed.auth.alg \
  | sort -u | tee /tmp/ev-summary.txt
```

3. Record per‑test metadata in a table (start/end timestamp, client MAC, AP BSSID, band, tool version, authorization reference).

4. Summarize findings in a single matrix:

| # | Test | Band | BSSID | Expected | Observed | Verdict |
|---|---|---|---|---|---|---|
| 1 | 6 GHz present & RNR advertised | 6 GHz | — | AP advertises RNR | | |
| 2 | PMF required on all BSSIDs of SSID | all | — | mfpr=1 everywhere | | |
| 3 | Mobility domain consistent |5/6 GHz | — | same MDID/r0kh | | |
| 4 | MLD per‑link security parity | 6 GHz | — | identical AKM/PMF | | |
| 5 | Neighbor report accuracy | 5/6 GHz | — | matches inventory | | |
| 6 | BTM honored, no downgrade | all | — | client leaves to WPA3 BSSID | | |
| 7 | Rogue BSSID rejected/PMF‑protected | all | — | no handshake captured | | |
| 8 | SAE anti‑clogging recovery time | 6 GHz | — | recovers< X s | | |

---

## Quick command index

```bash
# Interface / band inventory
iw dev
iw phy phy0 info | sed -n '/Band 5/,/Band 6/p'
iw reg get

# Scanning
sudo iw dev wlan0 scan
sudo iw dev wlan0 scan freq 5955
sudo iw dev wlan0 link

# Client state
sudo wpa_cli -i wlan0 status
sudo wpa_cli -i wlan0 reassociate
sudo wpa_cli -i wlan0 event
sudo wpa_cli -i wlan0 list_networks

# Capture
sudo tcpdump -i wlan0 -e -s 0 -w /tmp/cap.pcap 'wlan or wlan'

# Element extraction
tshark -r /tmp/cap.pcap -Y 'wlan.fc.type_subtype == 0x0008' -T fields \
  -e wlan.bssid -e wlan.freq -e wlan.ssid -e wlan.rsn.akms.type \
  -e wlan.rsn.capabilities.mfpr -e wlan.rsn.capabilities.mfpc
tshark -r /tmp/cap.pcap -Y 'wlan.fc.type_subtype == 0x000c' -T fields \
  -e wlan.bssid -e wlan.fixed.auth.alg
tshark -G fields | grep -iE 'akms|mfpr|fti|rnr|mld|mobility|neighbor'

# Injection / rogue testing (authorized scope only)
sudo airmon-ng start wlan0
sudo airodump-ng -w rogue.pcap --bssid <BSSID> wlan0mon
sudo airodump-ng -a 10 -c 3 -b <BSSID> wlan0mon
```
