# Wi-Fi Mesh & EasyMesh Field Playbook

## Scope & Decision Point

Two unrelated technologies share the word "mesh." Identify which one the target implements **before** running any command. Applying 802.11s tooling to a consumer EasyMesh satellite produces noise, and vice versa.

**When to use:** Any assessment of a multi-AP / "mesh" home or enterprise WLAN where coverage spans more than one radio or where an SSID is served by several BSSIDs.

| Signal | Likely target | Primary focus |
|---|---|---|
| `iw dev` shows `type mesh` on any iface | IEEE 802.11s | Peer admission, HWMP path control |
| Multiple BSSIDs, same SSID, no `mesh` iface | EasyMesh / proprietary multi-AP | Agent adoption, backhaul, controller auth |
| 1905.1 traffic (EtherType `0x88CC`) on wired segment | EasyMesh control plane | Onboarding, policy distribution, AL reachability |
| APs wired back to a gateway that acts as controller | EasyMesh (controller co-located) | Controller API/CLI, agent credentials |

**Action 1 — Enumerate radios and AP roles**

```bash
iw dev
iw list
iw dev wlan0 info
```

**Action 2 — Enumerate visible APs and backhaul SSIDs**

```bash
iw dev wlan0 scan | grep -E 'SSID|BSSID|signal|freq'
nmcli -f IN-USE,SSID,BSSID,MODE,DEVICE dev wifi list --rescan yes
```

**Action 3 — Map topology (client → AP → upstream → controller)**

```bash
ip neigh show
ip route show
sudo tcpdump -ni any -e 'ether proto 0x88cc or ether proto 0x888e' -w mesh_control.pcap
```

Note: `0x88CC` = IEEE 1905.1 AL. `0x888E` = EAPOL. Capture both — 1905.1 over AL carries the EasyMesh control plane, EAPOL over AL is agent authentication.

**Action 4 — Record topology before touching it**

| Hop | From → To | Link type | Credential/protocol found | Notes |
|---|---|---|---|---|
| Fronthaul | client → AP | WPA2/WPA3 | SSID + PSK | Client-facing |
| Backhaul | AP → upstream | Wired or WiFi | ? | Often weaker than fronthaul |
| Control | controller → agent | 1905.1 | ? | Separate from data plane |

---

## 802.11s: Peering & Authentication

802.11s nodes form **peer links**; a frame may traverse multiple hops. Roles: **MP** (mesh point), **MAP** (mesh AP serving clients), **MPP** (mesh portal, bridges to another network).

Authentication is two independent stages:

1. **SAE** — derive peer key material from the shared mesh password.
2. **AMPE** — Authenticated Mesh Peering Exchange; installs per-neighbor link keys.

A fronthaul SSID/PSK grants **no** mesh membership, and mesh membership grants **no** client SSID access. Test them separately.

**When to use:** Target exposes `type mesh` interfaces, or peer links are visible in `iw dev ... mesh dump`.

**Action 1 — Dump mesh interface state and peers**

```bash
iw dev wlan0 info
iw dev wlan0 mesh dump
iw dev wlan0 mesh path dump
```

`mesh dump` lists Mesh IDs, peer link status and per-neighbor path metrics. `mesh path dump` shows the HWMP topology the mesh actually believes in.

**Action 2 — Enumerate advertised mesh IDs (mesh ID ≠ client SSID)**

```bash
iw dev wlan0 scan | grep -A2 'Mesh ID'
sudo iw dev wlan0 mesh dump | grep -i 'mesh id'
```

**Action 3 — Attempt peering with an unauthorized mesh password**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/mesh-unauth.conf -dd
```

```ini
# /tmp/mesh-unauth.conf
network={
    ssid="MESH-FRONTHAUL-SSID"
    mesh_id="TARGET-MESH-ID"
    mesh_peering=sae
    sae_password="WRONG-PASSWORD"
    mesh_rssi_threshold=-80
}
```

**Expected negative result:** SAE fails; no entry appears in `iw dev wlan0 mesh dump`.

**Action 4 — Attempt peering with the fronthaul PSK reused as mesh password**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/mesh-reuse.conf -dd
```

```ini
# /tmp/mesh-reuse.conf
network={
    ssid="MESH-FRONTHAUL-SSID"
    mesh_id="TARGET-MESH-ID"
    mesh_peering=sae
    sae_password="FRONTHAUL-PSK-HERE"
    mesh_rssi_threshold=-80
}
```

**Finding to report:** Credential reuse between client-facing and mesh backhaul credentials. Severity rises if the fronthaul PSK is also the mesh password.

**Action 5 — Confirm peering actually resulted in a peer link**

```bash
iw dev wlan0 mesh dump
iw dev wlan0 mesh path dump
```

---

## 802.11s: HWMP Path Manipulation

Peer authentication answers *"may this node peer?"* — it does **not** answer *"which peer carries my frame?"* HWMP selects paths using PREQ/PREP exchanges, freshness counters and path metrics, optionally anchored at a root node that advertises paths toward itself.

**Threat model:** A legitimately admitted node (stolen mesh password, rogue AP, prior employee credential) can influence traffic placement even with an encrypted, correctly authenticated peer link.

**When to use:** You have a valid mesh credential, or you want to determine whether an unauthorized node can influence path selection without full authentication.

**Action 1 — Establish baseline path state**

```bash
iw dev wlan0 mesh path dump
sudo tcpdump -ni wlan0 -e 'wlan type 0x8x' -w hwmp.pcap
```

**Action 2 — Observe PREQ/PREP between legitimate nodes (passive)**

```bash
sudo tcpdump -ni wlan0 -vv -S 'wlan.sa = 0x8x || wlan.ds = 0x8x'
```

Note which node originates PREQ and which node answers PREP — this identifies the current root/path owner.

**Action 3 — Attempt to install a competing root / higher metric path**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/mesh-root.conf -dd &
iw dev wlan0 mesh path dump
```

```ini
# /tmp/mesh-root.conf
network={
    ssid="MESH-FRONTHAUL-SSID"
    mesh_id="TARGET-MESH-ID"
    mesh_peering=sae
    sae_password="VALID-MESH-PASSWORD"
    mesh_rssi_threshold=-70
}
```

**Action 4 — Validate whether traffic can be forced through the injected node**

```bash
# From a client associated to the mesh:
ping -c 4 <far-side-host>
sudo tcpdump -ni wlan0 -e icmp
```

**Finding to report:** Path-metric manipulation / root-node impersonation in HWMP, enabling traffic redirection or blackholing inside the backhaul. Note that link encryption is unaffected — the weakness is routing, not crypto.

**Action 5 — Test peer-link key isolation**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/mesh-alt.conf -dd
```

Attempt peering with a *different* Mesh ID using the same password; then attempt the same Mesh ID with a different password. Neither should succeed.

---

## EasyMesh Control Plane

EasyMesh coordinates APs through a **controller** that pushes SSIDs, radio parameters and steering policy to **agents** on the APs. Management uses **IEEE 1905.1** messages over existing links. The controller is frequently co-located on the gateway rather than a separate appliance.

Agent onboarding (adoption) happens **before** configuration is issued. Products may use **WPS**, **DPP**, or vendor-specific methods. DPP is *not* a synonym for EasyMesh.

**Core risk:** a deployment can present a hardened WPA3 fronthaul while exposing a weak onboarding flow, a weak backhaul, or the1905.1 control plane to an unauthorized segment.

**When to use:** 1905.1 traffic is visible, or multiple APs are managed as a set.

**Action 1 — Confirm 1905.1 presence and segment exposure**

```bash
sudo tcpdump -ni any -e 'ether proto 0x88cc' -w al-1905.pcap
tcpdump -r al-1905.pcap -e -nn | head -50
```

**Action 2 — Enumerate AL MAC addresses (1905.1 AL MAC well-known range)**

```bash
ip neigh show | grep -iE '02:00:00:00:00:0[0-9a-f]'
```

**Action 3 — Extract and decode management messages**

```bash
tshark -r al-1905.pcap -V -Y 'eth.type == 0x88cc' > al1905.txt
grep -iE 'WSC|Device Information|Steering|Backhaul|Wifi Configuration' al1905.txt
```

**Action 4 — Determine where the controller lives**

| Indicator | Interpretation |
|---|---|
| 1905.1 traffic terminates on the gateway | Co-located controller |
| 1905.1 peer is a distinct host/IP | Dedicated controller — attack that host directly |
| Controller on a management VLAN separate from clients | Segmented (good) — verify agent backhaul still crosses untrusted zones |

**Action 5 — Test reachability of the control plane from an unauthorized segment**

```bash
# From a client-side host:
sudo tcpdump -ni eth0 -e 'ether proto 0x88cc'
nmap -Pn -p 22,23,80,443,5005,8080,8443,9090,1905 <controller-ip>
```

**Finding to report:** 1905.1 control plane reachable from a segment that should only host clients (missing segmentation), or controller exposed with weak/guessable admin credentials.

**Action 6 — Assess agent adoption/authentication method**

| Method | Where to look | Test |
|---|---|---|
| WPS | `wps_cli` on the agent, PIN on the controller | PIN is often printed/stated in the app |
| DPP | QR code / bootstrap key in vendor app | Bootstrap key often reused across fleet |
| Vendor-specific | Vendor admin UI/API | Default creds, unauthenticated REST endpoints |

```bash
wpa_cli -i wlan0 status
wpa_cli -i wlan0 wps_pin_request00000000
```

---

## EasyMesh Backhaul & Onboarding

Backhaul links (AP → upstream) are frequently **weaker than the fronthaul**: WPA2-PSK with a fixed lab PSK, open/bridged VLAN, or an ad-hoc SSID. Wireless backhaul may be an ordinary station-to-AP connection and need not be 802.11s at all.

**When to use:** Satellite APs reach the gateway over Wi-Fi or over a lightly controlled wired segment.

**Action 1 — Identify the backhaul SSID and its cipher**

```bash
iw dev wlan0 scan | grep -B4 -A6 'backhaul'
sudo tcpdump -ni wlan0 -vv -S 'wlan.fc.type_subtype == 0x0b || wlan.fc.type_subtype == 0x08'
```

**Action 2 — Determine cipher suite in use on backhaul**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/observe.conf -dd
```

```ini
# /tmp/observe.conf
network={
    ssid="BACKHAUL-SSID"
    key_mgmt=WPA-PSK
    psk="OBSERVE-ONLY"
}
```

**Action 3 — Test backhaul cipher downgrade / weak key acceptance**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /tmp/backhaul-psk0.conf -dd
```

```ini
# /tmp/backhaul-psk0.conf
network={
    ssid="BACKHAUL-SSID"
    key_mgmt=WPA-PSK
    psk="00000000"
}
```

**Action 4 — Check for unauthenticated backhaul (open SSID or captive-style bridge)**

```bash
nmcli device wifi connect "BACKHAUL-SSID" --timeout 20
ip -br addr
ip route show
ping -c 3<gateway-or-controller-ip>
```

**Finding to report:** Backhaul reachable/joinable with a weak, shared, or default PSK; or backhaul SSID open. Impact: full lateral reach into the mesh fabric from a client-segment foothold.

**Action 5 — Check for cross-segment bridging between fronthaul and backhaul**

```bash
ip route show
sudo bridge link show
sudo arp -an | head -50
```

---

## Lab: Build a Protected 802.11s Mesh (Reference Setup)

**Preconditions:**
- Two Linux hosts with compatible Wi-Fi radios supporting `mesh` mode (`iw list` must list `Supported interface modes: ... * mesh`).
- `iw`, `wpa_supplicant` (>= 2.7 for SAE mesh peering), `hostapd` if a MAP role is needed.
- Two radios that can hear each other (RF link, no client isolation).
- A mesh password shared by both nodes.

**Action 1 — Verify mesh mode support**

```bash
iw list | grep -A20 'Supported interface modes'
```

**Action 2 — Put the radio into mesh mode**

```bash
sudo ip link set wlan0 down
sudo iw dev wlan0 set type mesh
sudo ip link set wlan0 up
```

**Action 3 — Configure the mesh point (node A)**

```bash
sudo wpa_supplicant -D nl80211 -i wlan0 -c /etc/wpa_supplicant/mesh-a.conf -dd
```

```ini
# /etc/wpa_supplicant/mesh-a.conf
network={
    ssid="LAB-MESH"
    mesh_id="LAB-MESH-ID"
    mesh_peering=sae
    sae_password="LAB-MESH-PASSWORD"
    mesh_rssi_threshold=-80
}
```

**Action 4 — Configure the mesh point (node B)** — identical Mesh ID, identical mesh password.

```ini
# /etc/wpa_supplicant/mesh-b.conf
network={
    ssid="LAB-MESH"
    mesh_id="LAB-MESH-ID"
    mesh_peering=sae
    sae_password="LAB-MESH-PASSWORD"
    mesh_rssi_threshold=-80
}
```

**Action 5 — Verify peering and path establishment**

```bash
iw dev wlan0 mesh dump
iw dev wlan0 mesh path dump
```

**Action 6 — Verify multi-hop forwarding (A ↔ C with B as relay)**

Assign static addresses on the mesh interface and ping across two hops:

```bash
sudo ip addr add 10.77.0.1/24 dev wlan0
sudo ip addr add 10.77.0.2/24 dev wlan0
ping -c 4 10.77.0.2
```

**Action 7 — Repeat Action 4 with a deliberately wrong mesh password on one node**

```bash
iw dev wlan0 mesh dump   # expect: no peer / no path established
```

**Note:** This lab exercises real 802.11s peering only. It is **not** a substitute for assessing a consumer EasyMesh deployment — EasyMesh satellites will not appear in `iw ... mesh dump`.

---

## Reporting Checklist

| # | Check | Command / evidence | Result |
|---|---|---|---|
| 1 | Mesh type identified (802.11s vs EasyMesh vs proprietary) | `iw dev`, 1905.1 capture | |
| 2 | Peer admission requires valid credential | `iw dev wlan0 mesh dump` after SAE attempt | |
| 3 | Fronthaul PSK ≠ mesh password | `mesh-reuse.conf` attempt | |
| 4 | Alternate Mesh ID rejected | peering attempt with changed `mesh_id` | |
| 5 | HWMP path/root not manipulable by unauthorized node | `iw dev wlan0 mesh path dump` comparison | |
| 6 | Control plane (1905.1) not reachable from client segment | `tcpdump ether proto 0x88cc` from client host | |
| 7 | Controller auth not default/weak | `nmap` + credential audit | |
| 8 | Agent onboarding (WPS/DPP/vendor) not abuseable | `wps_cli`, DPP bootstrap key audit | |
| 9 | Backhaul cipher/PSK not weaker than fronthaul | `wpa_supplicant` + `scan` | |
| 10 | Fronthaul/backhaul not bridged across trust boundaries | `ip route`, `bridge link` | |
