# Cisco Smart Install (TCP/4786) Field Playbook

## Scope and authorization

All actions below require written authorization from the asset owner and a defined test window. Cisco Smart Install exposes device configuration and image delivery; retrieved configs contain credentials. Handle output as secret material.

## Fingerprinting the Smart Install service

**When to use:** First step for any Cisco switch engagement, or when triaging an unexplained open port during external recon.

1. Confirm the port is actually Smart Install and not another service or a NAT artifact.

```
nmap -sV -p 4786 <target>
```

2. Note the reported product/version. Smart Install presence is version-dependent — Cisco IOS and IOS XE releases before the fix are the only targets for the memory-corruption techniques.
3. Distinguish director from client roles. The **client** on TCP/4786 is the vulnerable role. A **director** accepts client connections on the same port and pushes configs/images; compromising it exposes an entire downstream fleet.
4. Treat a *failed* virtual-lab test as inconclusive: many virtual images do not implement Smart Install at all. Confirm the image actually listens on 4786 before concluding the technique is inapplicable.

Reference port state:

```
PORT     STATE SERVICE
4786/tcp open  smart-install
```

## CVE-2018-0171 remote code execution / crash

**When to use:** Against a **client** device with Smart Install client enabled, running an **unpatched** IOS or IOS XE release, where TCP/4786 is reachable.

**Preconditions:**
- Unpatched release. Cisco shipped fixed IOS/IOS XE software for this advisory — patched devices are not exploitable regardless of configuration.
- Smart Install client functionality enabled on the device (default on many platforms; some images ship it disabled).
- Network path to TCP/4786. Layer 2-adjacent access is typical; reachability from outside requires the switch to be exposed or tunneled.
- Authorization covering device reload/crash. The overflow may reboot the device or trigger a watchdog — coordinate the window so a crash is not misread as an outage caused by unrelated activity.

**CVE-2018-0171 is the vulnerability that SIET exploits — it is not a separate attack surface.**

1. Test the exposure non-destructively first with SIET's default scan mode (no payload options) to determine whether the client answers on 4786.
2. If the client answers and is unpatched, proceed with the configuration-retrieval technique.
3. If a crash/reload occurs, the device is vulnerable and the test is complete — verify the device returns to service and log the reload with timestamps.

## Retrieving the device configuration with SIET

**When to use:** Confirmed unpatched Smart Install **client** that responds on TCP/4786. Use to prove impact and to inventory downstream credentials.

**Preconditions:**
- SIET installed on the attacker host.
- Root privileges required (raw socket / interface-level access).
- Python 2 runtime for the original release.
- Target reachable on TCP/4786.

1. Install/clone SIET and confirm it runs.
2. From the SIET source directory, request the configuration with `-g` and pass the target with `-i`:

```
sudo python2 siet.py -g -i <target_ip>
```

3. Read the retrieved configuration from SIET's `tftp/` directory — that is where SIET places the file it pulled from the switch.

```
ls -l tftp/
```

4. Immediately treat the retrieved file as credential material:
   - Move it into the engagement's encrypted secret store; do not leave it in `tftp/` on a shared or logged machine.
   - Extract username/privilege/SNMP/vty/AAA secrets and other embedded credentials (radius keys, TACACS secrets, certificates, enable passwords).
   - Record what was found and whether it enables access to *other* devices in the topology.
5. Check the config for director-side details (director IP, shared secret for the Smart Install protocol, image list) — these point to the director and the wider management plane.

## Hardening and detection (defensive validation)

**When to use:** To confirm remediation on a client after the advisory fix, and to advise the owner when Smart Install must stay enabled.

**Preconditions:** Administrative access to the device (console/SSH).

1. Where Smart Install is not needed, disable it on the device:

```
no vstack
```

2. Where Smart Install must remain enabled (director-managed fleets), restrict TCP/4786 at the perimeter and on the switch so only the director's address can reach clients:

```
access-list <acl_name> permit tcp host <director_ip> eq 4786
access-list <acl_name> deny   tcp any eq 4786
```

Apply the ACL to the interface facing untrusted segments.

3. Verify the fixed release is deployed on all clients and directors; patch first — ACLs are defense in depth, not a substitute for the fixed image.
4. Detection: alert on any inbound TCP/4786 traffic from outside the management network. Legitimate traffic is limited to director→client on the management VLAN.

## Command quick reference

| Purpose | Command |
|---|---|
| Confirm service and version | `nmap -sV -p 4786 <target>` |
| Retrieve config (SIET) | `sudo python2 siet.py -g -i <target_ip>` |
| Locate retrieved file | `ls -l tftp/` |
| Disable Smart Install | `no vstack` |
| Allow only director | `access-list <acl> permit tcp host <director_ip> eq 4786` |
| Block all other sources | `access-list <acl> deny tcp any eq 4786` |
