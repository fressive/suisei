# Wi-Fi Easy Connect / DPP — Operational Field Playbook

## Scope

DPP (Wi-Fi Easy Connect) is a **device-onboarding protocol**, not a Wi-Fi encryption mode. The operator's goal is to determine whether a target network or device uses DPP, capture the material DPP exchanges, and reproduce the onboarding exchange in a lab.

Key ground truth for the operator: **the DPP QR code contains a public bootstrapping key, never the Wi-Fi password.** Passive capture yields public keys, public action frames, and (in cleartext portions of the bootstrap) bootstrap info — not private keys and not PSK/SAE credentials. Do not report "password disclosed from QR" — it is wrong.

## Identify DPP artifacts

**When to use:** you have a QR code, sticker, or onboarding screen from a target device and need to know whether it is DPP or a plain Wi-Fi QR.

| Artifact | Marker | Meaning |
|---|---|---|
| Legacy Wi-Fi QR | `WIFI:T:` | SSID + password in cleartext (e.g. `WIFI:T:WPA;S:Home;P:<pass>;;`) |
| DPP QR (key bootstrap) | `DPP:K:` | Public bootstrapping key, optionally `C:` channel, `M:` MAC hint |
| DPP QR (identifier bootstrap) | `DPP:I:` | DPP identifier; bootstrapping key resolved out-of-band |
| DPP URI fields | `DPP:` prefix, `;;` terminator | URI-style encoding; vendor/extension fields may follow |

**Actions**

1. Photograph or screenshot the QR; do not scan it against the live network first.
2. Decode it locally:
   ```bash
   zbarimg --raw -q target-qr.png
   ```
3. Confirm the prefix. Anything starting with `DPP:` is DPP; anything starting with `WIFI:` is a legacy credential leak — capture it as a finding on its own.
4. Extract the key material for later use:
   ```bash
   zbarimg --raw -q target-qr.png | tr ';' '\n' | grep -E '^(K|I|C|M):'
   ```
5. Treat `C:` (channel) and `M:` (MAC) as **hints, not authentication material** — they aid radio discovery and can be spoofed.

**Preconditions:** `zbar` (`apt install zbar-tools`) or any offline QR decoder. Decode offline; sending a target QR to an online decoder leaks the bootstrap material to a third party.

## Map roles

**When to use:** you need to know which side of the exchange to emulate (Configurator vs Enrollee).

| Role | Function | Typical device | Operator relevance |
|---|---|---|---|
| Configurator | Chooses network, role, credentials; sends them to the Enrollee | Phone app, router UI | Must be authenticated if mutual bootstrap is used |
| Enrollee | Generates bootstrap keypair, receives config, then joins the AP | Smart plug, TV, printer | Victim of provisioning abuse |

**Actions**

1. Roles are **authorization roles, not AP/client roles**. Either side may start the exchange; a DPP-capable AP may itself be enrolled.
2. Determine which bootstrap method was used — the authentication strength differs:
   - One-sided bootstrap (QR/NFC/BLE transfer of the Enrollee's public key): the Enrollee is authenticated, the Configurator is **not** cryptographically bound to a known identity.
   - Mutual bootstrap (both sides exchange keys, e.g. NFC/BLE proximity or a PIN/digest comparison): both are authenticated.
3. Record the bootstrap method as a **finding on its own** when one-sided: the Enrollee accepts configuration from anyone who learns its public key, subject to proximity/radio discovery and any operator confirmation on screen.
4. When the target provides a **PIN** or a short numeric/alphabetic string next to the QR, that is the mutual-authentication tie — treat it as a shared secret to be harvested, and confirm the two devices actually present it before claiming mutual bootstrap.

## DPP protocol phases

**When to use:** you are capturing traffic and need to know which phase a frame belongs to and what it can leak.

| Phase | Transport | What is exchanged | Operator-visible material |
|---|---|---|---|
| Bootstrap | QR / NFC / BLE | Enrollee public bootstrapping key (+ optional channel/MAC) | Public key only; the QR itself |
| Authentication | 802.11 Public Action frames (DPP OUI) | DPP Public Action frames, elliptic-curve key exchange, signature over the Enrollee's bootstrap key | Public keys, nonces, signatures — **no private keys** |
| Configuration | Protected channel over the above | Network choice, role, and either WPA2/WPA3 credential material or a DPP **Connector** | Connector (signed credential), or network credential in encrypted form |
| Network Introduction | Normal 802.11 association | DPP-based mutual recognition, fresh access keys | Connector may be presented in clear at introduction in older Private Introduction; hidden in newer modes |
| Reconfiguration | Protected channel, no re-scan needed | Updated network/role settings | Updated connector |

**Actions**

1. Filter captured traffic to DPP Public Action frames. DPP uses Wi-Fi Alliance OUI `50:6f:9a` inside Public Action frame vendor IEs:
   ```bash
   tshark -i wlan0 -Y 'wlan.fc.type_subtype == 0x0b' -V
   ```
2. Narrow to the DPP OUI and dump the exchange:
   ```bash
   tshark -i wlan0 -Y 'wlan.fc.type_subtype == 0x0b && wlan.tag.number == 221' \
     -T fields -e frame.number -e wlan.ssid -e data.data
   ```
3. Confirm the protected-channel transition: before the key exchange completes, bootstrap frames carry the key in the clear; after it, configuration payload fields are encrypted (you will see garbage/short opaque blobs rather than readable SSIDs).
4. Extract visible identifiers from any decoded bootstrap frame — bootstrapping key hash, initiator address, and any **connector** that appears in cleartext in a later Network Introduction.
5. Report the phase reached, not merely "DPP present". "DPP bootstrap observed, key exchange incomplete" and "DPP connector observed in cleartext" are materially different findings.

**Preconditions:** monitor-mode-capable adapter; a DPP peer must be actively pairing during capture, since the bootstrap exchange is short and only occurs at onboarding time.

## Detect DPP-capable devices passively

**When to use:** you need to know which hosts support Easy Connect before attempting onboarding or social engineering of an operator.

**Actions**

1. Enumerate nearby BSSIDs and look for the DPP/SAE indicators in the IE dump:
   ```bash
   iw dev wlan0 scan | grep -iE 'SAE|Easy Connect|RSN:' -A2
   ```
2. Look for a **DPP network access identifier** or a DPP-specific AKM advertised alongside SAE. SAE alone is not evidence of DPP — SAE is usable without Easy Connect.
3. Check vendor OUI/OUIs of the AP and of discovered clients for Easy Connect branding; record vendor and model for known-issue lookup.
4. Enumerate connected stations and their IEs:
   ```bash
   iw dev wlan0 station dump
   ```
5. Correlate: a device that emits DPP Public Action frames during an onboarding attempt is confirmed DPP-capable even if the SSID advertises nothing special.

## Establish a DPP lab

**When to use:** you need a reproducible Configurator→Enrollee exchange to observe what a real device exposes, and to validate a capture workflow.

**Preconditions**

- Three logical radios (or one adapter plus two VAPs if the driver allows): **destination AP**, **Enrollee**, **Configurator**. Separate physical radios are strongly preferred — DPP association occurs before the normal WLAN join and driver capability negotiation is finicky on a single channel.
- `hostapd` and `wpa_supplicant` **built with DPP support**. Verify before starting:
  ```bash
  hostapd -v
  wpa_supplicant -v
  grep -i dpp /etc/hostapd/hostapd.conf | head -40
  ```
  Option names vary across releases (2.7 → 2.11+); always read the shipped example config rather than trusting memory. `wpa_cli` must list `dpp_*` commands:
  ```bash
  wpa_cli -i wlan0 help | grep -i dpp
  ```
- Kernel driver with AP+STA support (`nl80211` recommended); regulatory domain set (`iw reg set <cc>`).

**Lab topology**

```
[AP radio]  SSID: DPP-Lab  (WPA2/WPA3, SAE+PSK)
[Enrollee]  wpa_supplicant, dpp_enrollee
[Configurator] wpa_supplicant or hostapd, dpp_configurator
```

**Step 1 — Destination AP**

```bash
cat > /tmp/dpp-ap.conf <<'EOF'
interface=wlan0
driver=nl80211
ssid=DPP-Lab
hw_mode=g
channel=6
ieee80211n=1
wpa=2
wpa_passphrase=ChangeMe_Lab_2024
wpa_key_mgmt=WPA-PSK SAE
rsn_pairwise=CCMP
EOF
hostapd /tmp/dpp-ap.conf &
```
Start `hostapd` on the AP radio; confirm the BSSID is up:
```bash
iw dev wlan0 info
```

**Step 2 — Enrollee (creates the bootstrap keypair)**

```bash
cat > /tmp/dpp-enrollee.conf <<'EOF'
ctrl_interface=/var/run/wpa_supplicant
ap_scan=1
network={
    ssid="DPP-Lab"
    key_mgmt=SAE
    ieee80211w=2
    sae_pwe=2
    eap={}
}
EOF
wpa_supplicant -B -i wlan1 -c /tmp/dpp-enrollee.conf &
```

**Step 3 — Export the bootstrap QR/URI**

```bash
wpa_cli -i wlan1 dpp_bootstrap_gen 1
wpa_cli -i wlan1 dpp_bootstrap_list
wpa_cli -i wlan1 dpp_bootstrap_info 1
```
Record the resulting `DPP:K:...` string (plus `C:`/`M:` hints) exactly as produced. This is the artifact a user would normally scan with a phone.

**Step 4 — Configurator consumes the bootstrap**

```bash
wpa_cli -i wlan2 dpp_bootstrap_add '<DPP:K:...>'
wpa_cli -i wlan2 dpp_bootstrap_info 1
```

**Step 5 — Trigger the exchange**

```bash
wpa_cli -i wlan1 dpp_bootstrap_select 1
wpa_cli -i wlan2 dpp_bootstrap_select 1
wpa_cli -i wlan1 status
```
The Enrollee must be selecting the bootstrapping key it generated (step 3); the Configurator selects the received key. `wpa_cli status` transitions through `DPP_...` states.

**Step 6 — Observe**

```bash
tshark -i wlan0 -f 'wlan' -w /tmp/dpp.pcapng
```

**Precondition caveat:** if `dpp_bootstrap_gen` is absent, the build lacks DPP support — do not attempt to work around it with hand-built frames; capture real-device traffic instead.

## Act as Configurator against a target

**When to use:** you hold a legitimate DPP QR (target device sticker, or an operator handed you their phone) and want to provision or to test whether the Enrollee accepts an unauthorized Configurator.

**Actions**

1. Import the target's bootstrap key into the Configurator:
   ```bash
   wpa_cli -i wlan2 dpp_bootstrap_add '<DPP:K:...>'
   ```
2. If the target also shows a PIN/digest for mutual bootstrap, enter it on the Configurator side per your build's `dpp_*` commands before selecting.
3. Select on both sides and watch the state machine:
   ```bash
   wpa_cli -i wlan2 dpp_bootstrap_select 1
   wpa_cli -i wlan1 status
   ```
4. Verify the outcome on the Enrollee's screen/state: a successful provisioning means the Enrollee accepted your credential.
5. Read the Configurator's issued credentials:
   ```bash
   wpa_cli -i wlan2 dpp_credential_list
   wpa_cli -i wlan2 dpp_credential_info 1
   ```
   The **Connector** is a signed network-access credential, not the WLAN password.
6. Test unauthorized-configurator behavior: provision a Configurator that presents the same bootstrap key but an **identity you control** (your own signing key/cert). If the Enrollee accepts, the device relies on one-sided bootstrap only — document it as **unauthenticated DPP onboarding**.

**Preconditions:** a real DPP-capable Enrollee under your control or a test device; the target's own bootstrap key; physical or radio proximity for discovery; the target must not require a user confirmation tap (many do — note this as a mitigating factor, not a bypass).

## Extract and reuse connectors

**When to use:** you captured a DPP exchange and want to determine whether a Connector is exposed and reusable for network access.

**Actions**

1. Search the capture for the connector blob and for its signed structure (version, network-access-key ID, role, expiry, Configurator signature):
   ```bash
   tshark -r /tmp/dpp.pcapng -Y 'wlan.fc.type_subtype == 0x0b' -V | grep -iE 'connector|netaccess|bootstrap'
   ```
2. Check the Local `wpa_supplicant` state for a stored connector:
   ```bash
   wpa_cli -i wlan1 dpp_credential_info 1
   ```
3. Test reuse: present the connector to the destination AP for a Network Introduction and observe whether the AP accepts a station that was never physically provisioned.
   ```bash
   wpa_cli -i wlan1 reassociate
   wpa_cli -i wlan1 status
   ```
4. Check expiry and role of the connector. A connector valid for the network but bound to a specific network-access key pair is not transferable to a different radio.

**Preconditions:** the connector must have been captured in a form your stack can replay; older Private Introduction presents it in cleartext at introduction time, newer variants hide it — if you cannot see it, that is expected, not a failure of capture.

## Rotate, reconfigure, and audit stale state

**When to use:** an enrolled device must be updated, or you need to assess how long old setup state remains valid.

**Actions**

1. Reconfiguration over an existing protected channel does **not** require rescanning the QR — that is why old bootstrap keys and connectors keep mattering long after provisioning.
2. Enumerate stored bootstrap entries and credentials on the device and on the AP:
   ```bash
   wpa_cli -i wlan1 dpp_bootstrap_list
   wpa_cli -i wlan1 dpp_credential_list
   ```
3. Remove obsolete entries and confirm the device re-authenticates:
   ```bash
   wpa_cli -i wlan1 dpp_bootstrap_remove 1
   wpa_cli -i wlan1 dpp_credential_remove 1
   ```
4. On the AP side, check for stale DPP network-access identifiers and connectors:
   ```bash
   hostapd_cli -i wlan0 all_sta
   ```
5. Assess the revocation surface: if a removed device still completes an introduction with an old connector, the deployment lacks connector revocation.

## Assessment checklist

**When to use:** converting captures and lab results into reportable findings.

| Check | How | Severity driver |
|---|---|---|
| Legacy Wi-Fi QR leaking PSK | Decode QR offline; look for `WIFI:T:` | Plaintext secret on a sticker |
| DPP QR leaks credentials | Decode; confirm absence of PSK | Informational only — DPP QR is a public key |
| One-sided (unauthenticated) bootstrap | Enrollee accepts a Configurator with an attacker identity | Onboarding spoofing |
| Connector exposed in cleartext | Inspect Network Introduction frames | Credential reuse |
| Connector reuse accepted by AP | Replay against destination AP | Network access without provisioning |
| Stale connector still valid after removal | Remove then re-test introduction | Weak revocation |
| No operator confirmation on Enrollee | Observe device behaviour during provisioning | Silent onboarding |

## Evidence handling

**Actions**

1. Save the raw QR string and its decode output as separate artifacts; the string is itself the bootstrap public key.
2. Store captures with the interface, channel, and time base intact:
   ```bash
   tshark -r /tmp/dpp.pcapng -w /tmp/dpp-clean.pcapng
   ```
3. Hash evidence:
   ```bash
   sha256sum /tmp/dpp.pcapng target-qr.png
   ```
4. Never submit a target's bootstrap key to an external decoder or online QR service — it is public but reusable for onboarding attempts.
5. In the report, state explicitly: DPP QR = public bootstrapping key; private key never left the device; no Wi-Fi password was obtained from the QR.
