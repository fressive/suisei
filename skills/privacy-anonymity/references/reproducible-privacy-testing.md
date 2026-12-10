# Privacy Testing Field Playbook

When to use: validating that a claimed privacy boundary holds under normal use, failure, recovery, and teardown — not merely that it connects. Scope strictly to infrastructure you own or are authorized to inspect; third-party "leak test" sites add another observer.

## Authorized test environment setup

When to use: before any measurement, so every observation has a known baseline and a named owner.

1. Assign three roles, ideally on separate providers/networks: operator endpoint, owned web/DNS endpoint, server-side log observer.
2. Record before each test:
   - Test ID, UTC start/end, operator, authorization reference.
   - Endpoint, OS, client versions, configuration hash.
   - Expected IPv4, IPv6, DNS, TLS, account, payment, and physical observations.
   - Logs to be inspected, their clocks and time zones.
   - Pass/fail rule and scheduled teardown time.
3. Use a synthetic account and tester-owned benign canary values. Never test a sensitive identity first.
4. Store local route/DNS captures only in the encrypted evidence store — they leak local identifiers.

| Asset | Role | Notes |
|---|---|---|
| Operator endpoint | Source of traffic | Runs privacy path (VPN/Tor/netns) |
| Owned web endpoint | Egress observer | Records source address, ASN, v4/v6, Host/SNI, headers, timestamps |
| Owned DNS zone | Resolver observer | Authoritative, query logs under tester control |
| Controller/payment/account dashboards | Secondary observers | Payment and account linkage |
| Local packet/route view | Internal observer | Proves interface selection |

## Network path: baseline capture

When to use: before enabling the privacy path, to fix the pre-change routing state.

1. On Linux, record routes and resolvers:

```
ip route
ip -6 route
resolvectl status
```

2. On macOS, record the equivalent:

```
route -n get default
netstat -rn -f inet6
scutil --dns
```

3. Save output only into the controlled evidence store.

## Network path: routing selection after connect

When to use: verifying the intended interface/table is actually selected for controlled destinations.

1. Enable the VPN, Tor daemon, or workload namespace.
2. Query route selection for controlled public addresses (substitute your own test server addresses, not the documentation ranges):

```
ip route get 192.0.2.10
ip -6 route get 2001:db8::10
```

3. Confirm the selected interface/table matches the design for both address families.

## Network path: end-to-end observation

When to use: confirming what the destination actually sees through the privacy path.

1. Set the owned endpoint URL and issue a unique benign request:

```
: "${PRIVACY_TEST_URL:?Set PRIVACY_TEST_URL to the owned HTTPS endpoint}"
curl --fail --show-error --silent \
"${PRIVACY_TEST_URL}/privacy-check/run-20260907-001"
```

2. Use a tester-controlled domain, authenticated TLS, and a non-sensitive path token.
3. Inspect server logs for: source address and expected egress, IPv4 vs IPv6, Host/SNI, user agent and application headers, exact timestamp, request reuse.
4. Do not add `X-Forwarded-For`, unique debug headers, or identity-bearing cookies to a request meant to be separated.

## DNS path test with owned canary

When to use: verifying resolver behavior without relying on a public leak-test site.

1. Configure an authoritative test zone whose query logs you control.
2. Query a unique random label through the compartment:

```
dig run-20260907-001.privacy-test.example A
dig run-20260907-001.privacy-test.example AAAA
```

3. Inspect the authoritative log. It normally shows the recursive resolver, not the client — compare that resolver against the intended VPN/Tor/application DNS design.
4. Random public DNS leak sites are unnecessary and add observers.

## Fail-closed behavior test

When to use: proving the workload blocks rather than silently falling back to the physical interface.

1. Start a benign request loop aimed at the owned endpoint, then stop the privacy path.
2. Check both address families and DNS:

```
: "${PRIVACY_TEST_URL:?Set PRIVACY_TEST_URL to the owned HTTPS endpoint}"
curl -4 --connect-timeout 5 "${PRIVACY_TEST_URL}/run-v4"
curl -6 --connect-timeout 5 "${PRIVACY_TEST_URL}/run-v6"
dig privacy-test.example
```

3. Repeat the kill test under each of these conditions:
   - Tunnel process crash.
   - Wi-Fi-to-Ethernet or hotspot switch.
   - Sleep/wake.
   - DHCP renewal.
   - Captive-portal state.
   - Provider reconnect or key expiry.
4. For a Linux namespace/container, stop the tunnel and confirm no alternate default route or resolver remains:

```
ip netns exec privacy-workload ip route
ip netns exec privacy-workload ip -6 route
ip netns exec privacy-workload resolvectl status
```

5. Deployment names and commands vary; do not paste them into a remote production host without console recovery.

## Local socket and packet inspection

When to use: confirming which process and interface actually carry the traffic.

1. With authorization, list sockets and owning processes:

```
ss -tpn
ss -upn
```

2. Capture packets for the owned address only:

```
sudo tcpdump -ni any 'host TEST_SERVER_IP'
```

3. Expect the physical interface to see the tunnel/bridge peer, with clear-destination traffic existing only at the intended layer.

## Tor and onion service test

When to use: validating Tor Browser path integrity and onion-service origin isolation.

1. In Tor Browser, open the Tor Project connection check and confirm Tor is in use. This is not identity proof.
2. Visit the owned HTTPS endpoint with a unique canary; confirm the endpoint sees a Tor exit, no identifying cookies, and the standard browser context.
3. Select New Identity, revisit with a different canary, and verify local state cleared as expected. An exit IP change is neither guaranteed nor the purpose of New Identity.
4. Access the onion service only through Tor Browser.
5. Confirm the service host exposes no public listener via an authorized external scan, and that application responses contain no public hostname or IP.
6. Inspect origin outbound DNS/HTTP, page templates, error pages, email/webhooks, and third-party assets — any direct fetch can disclose the origin or operator account.
7. If client authorization is enabled, confirm an uncredentialed clean Tor Browser cannot connect and a credentialed one can.
8. Rotate a test authorization key; confirm the revoked client loses access while the onion identity stays unchanged.

## Browser compartment test

When to use: detecting personal state bridging into the privacy compartment.

1. Build a controlled page that records only the fields required, with short retention.
2. Compare personal vs privacy compartments across:

| Dimension | Check |
|---|---|
| Client storage | Cookies, localStorage, service workers, cache |
| Account state | Browser sync, login state |
| Fingerprint surface | Language, time zone, screen/window dimensions, fonts |
| WebRTC | Network candidates |
| Extensions | Permissions and extension-visible modifications |
| Server view | TLS/HTTP user-agent data |

3. Do not attempt to make Tor Browser "more random." Pass condition = similarity to its standard anonymity set and absence of personal state.
4. Exercise cross-compartment bridges: copy/paste, drag/drop, downloaded-file opening, password-manager suggestions, identity-provider buttons.

## OS isolation: Tails

When to use: verifying session and persistence boundaries.

1. Create a benign file/canary in a session without Persistent Storage.
2. Shut down fully, reboot, confirm the file is gone.
3. Enable exactly one required persistence category, repeat, and confirm unrelated browser/application state is not retained.
4. Verify the Unsafe Browser cannot be used for sensitive activity after portal login, and that Tor applications reconnect normally.

## OS isolation: Whonix and Qubes

When to use: proving net-qube isolation and qube-to-qube path restrictions.

1. Stop the Gateway/net qube; prove the Workstation/app qube reaches neither IPv4, IPv6, nor DNS.
2. Attempt only the explicitly configured inter-qube clipboard/file path; confirm other shared-folder and device paths are absent.
3. Open a benign test document in a disposable qube, close it, and confirm state disappears.
4. Confirm the vault qube has no NetVM and cannot acquire one via a template or default change.
5. Snapshot/restore a test VM and inspect whether identity-bearing state unexpectedly returns.

## Communications metadata test

When to use: mapping messenger registration and metadata exposure with controlled participants.

1. Create test-only participants on controlled devices.
2. Record registration requirements: phone number, app-store account, source IP, push service, username, or invitation.
3. Send one benign message while inspecting notification previews, linked desktops, wearables, and backups.
4. Verify safety/security codes over an independent path.
5. Disable receipts/push or enable Tor/local transports one at a time; observe reliability and metadata changes.
6. Export or restore a test backup; document exactly which profile, contacts, and history it contains.
7. Lose/revoke a test device; confirm remaining participants see the expected key/device change.
8. Do not contact uninvolved people or generate abusive traffic.

## File sanitization test

When to use: verifying a shared file does not carry author or path identifiers.

1. Hash and preserve the original in encrypted evidence storage:

```
sha256sum ./original/file > ./original/file.sha256
```

2. Create a cleaned copy using the format-specific process from your sanitization procedure.
3. Compare metadata inventories:

```
exiftool -a -u -g1 ./original/file
exiftool -a -u -g1 ./clean/file
```

4. Render/open the copy in a disposable context; check hidden content, attachments, links, forms, layers, thumbnails, and visual identifiers.
5. Search only the staged copy for known canary author/email/path strings.
6. Hash the final output and have a second person verify the exact file being published.
7. Absence from ExifTool output is not proof of anonymity — format internals, pixels, prose, and distribution records persist.

## Payment privacy test

When to use: verifying who observes each payment attribute, using minimal value or a sandbox.

1. Write the expected view for payer, payee/merchant, issuer/exchange, network/node, public ledger, and accountant/controller.
2. Create a unique test invoice/merchant context without false identity.
3. Pay once; collect your own receipt, statement, merchant dashboard, wallet/node log, and public-chain view where applicable.
4. Check whether amount, timestamp, address/token, account, IP/device, delivery, and refund route match the observer table.
5. Bitcoin: inspect address reuse, selected inputs, change outputs, and later consolidation in coin-control view.
6. Shielded protocols: verify the actual pool/path and what a viewing key reveals. Do not infer privacy from wallet branding.
7. E-cash/Taler: test backup/recovery, refund, and redemption with small value; document mint/exchange/federation boundary records.
8. Revoke a virtual card/test credential; confirm later authorization fails while legitimate refund handling still works.
9. Reconcile and retain required tax/authorization evidence, encrypted.
10. Never create circular transfers, threshold-splitting, fake purchases, or suspicious refunds as a "privacy test."

## Authorized red-team accountability drill

When to use: validating that a SOC can detect and a controller can attribute and stop a source within the rules of engagement.

1. Run a tabletop, then a technical drill.
2. Operator launches a benign canary from each approved source path.
3. Target SOC records detections without receiving operator identity if blind testing is intended.
4. Controller resolves source → engagement → operator from the escrowed map and signed job record.
5. Controller issues the emergency stop; operator and infrastructure owner demonstrate shutdown within the ROE deadline.
6. Provider abuse desk receives the correct 24/7 contact and authorization reference.
7. Evidence shows target, time, tool/job, and operator without retaining unnecessary payload content.
8. A second operator verifies credential revocation and resource teardown.
9. Fail the readiness review if the SOC can trivially see personal/home infrastructure, or if the controller cannot rapidly attribute and stop the source.

## Test record template

When to use: every test, for audit and retest traceability.

```
Test ID / date (UTC):
Authorization / owner:
Claim under test:
Expected observers:
Endpoint + versions:
Configuration hash:
Normal result:
Failure/reconnect result:
Server/provider/account evidence:
Unexpected linkage:
Pass/fail:
Remediation + retest ID:
Evidence retention/deletion date:
```
