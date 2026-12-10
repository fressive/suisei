# SMTP Pentest Field Playbook

## Preconditions & Test Setup

Requirements before any SMTP test:

| Item | Requirement |
|---|---|
| Target | Host + port reachable from your source IP (`25`, `465`, `587`) |
| Identity | Source IP allowlisted where the server filters by peer address |
| TLS | `openssl s_client` for implicit TLS (465) or STARTTLS upgrade |
| Tools | `nc`/`ncat`, `openssl`, `swaks` (optional), `smtp-cli` (optional) |
| Controlled mailbox | An external address you own, on a domain the server must not relay to |
| Loopback identity | `127.0.0.1` or the server's own IP, used only for identity-override tests |
| Timing | Run each transaction on a fresh TCP connection; do not reuse state across tests |

Baseline capture of the greeting before anything else:

```
nc -v target.mail.example 25
```

Note the banner: version string, hostname, and any 5xx/`220` reply code. Store it for the report.

---

## Protocol Handshake & Extension Discovery

**When to use:** Always first — every capability test (AUTH, STARTTLS, SIZE, XCLIENT) depends on what the `EHLO` response advertises.

1. Open a plain TCP connection to port 25.
2. Wait for the `220` greeting.
3. Send `EHLO` with an FQDN you control (some servers treat it as a client identity).
4. Read the full multiline `250-` response; the final line starts with `250 ` (space, not hyphen).
5. Record each advertised extension keyword — `SIZE`, `AUTH`, `STARTTLS`, `XCLIENT`, `XFORWARD`, `PIPELINING`, `ENHANCEDSTATUSCODES`, `DSN`, `CHUNKING`, `BINARYMIME`, `SMTPUTF8`, `REQUIRETLS`.
6. Repeat with `HELO` to compare the legacy single-line response; some servers expose less (or more) over HELO.

```
EHLO audit.example
```

```
HELO audit.example
```

Extension discovery over TLS:

```
openssl s_client -quiet -connect target.mail.example:587 -starttls smtp
```

```
openssl s_client -quiet -connect target.mail.example:465
```

Interpret the gap between the two: a server advertising `STARTTLS` but not `REQUIRETLS`/`REQUIRETLS` on 587 accepts plaintext mail.

---

## Envelope Relay Testing

**When to use:** Determine whether the server is an open relay, and whether its relay policy keys on the real peer address or on a claimed identity.

1. Send `EHLO`.
2. Send `MAIL FROM` with a sender address on a domain you control.
3. Send `RCPT TO` with one external recipient you control.
4. Read the reply to `RCPT TO`: `250`/`251` = accepted, `550`/`553` = refused.
5. Stop at `RCPT TO`. Do **not** issue `DATA` unless you intend to deliver a test message; RCPT acceptance alone proves the relay decision.
6. Repeat with `RCPT TO` for an internal/corporate domain. `250` on an internal domain plus `250` on an external domain is a probable open relay.
7. Repeat with `MAIL FROM:<>` (null sender, used for bounces). Acceptance here combined with external acceptance is a classic null-sender relay path.
8. Close with `QUIT`.

```
EHLO audit.example
MAIL FROM:<sender@audit-domain.example>
RCPT TO:<external-recipient@controlled-domain.example>
RSET
QUIT
```

```
EHLO audit.example
MAIL FROM:<>
RCPT TO:<external-recipient@controlled-domain.example>
RSET
QUIT
```

Interpretation table:

| MAIL FROM result | RCPT TO result | Meaning |
|---|---|---|
| 250 | 250 external | Open relay unless the client IP is allowlisted as a trusted relay |
| 250 | 550 internal | Relays to external only, or policy-driven refusal |
| 550 | — | Sender rejected; policy filters on envelope sender (SPF/allowlist) |
| 550 | 550 | Fully closed relay |

`MAIL FROM` sets the *envelope* sender. It is unrelated to the `From:` header inside the message body.

---

## Transaction State Manipulation (RSET)

**When to use:** To clear a half-built transaction and prove the server tracks state per connection, or to abandon a transaction without dropping the TCP session.

1. Send `EHLO`.
2. Send `MAIL FROM` and one or more `RCPT TO`.
3. Send `RSET` — expect `250`.
4. Immediately send `RCPT TO` again with a recipient that was accepted in step 2.
5. A `550`/`503` after `RSET` confirms state was cleared; a `250` indicates the server did not reset as expected.
6. `RSET` must not close the connection — verify with `NOOP` (expect `250`) and then `QUIT`.

```
EHLO audit.example
MAIL FROM:<sender@audit-domain.example>
RCPT TO:<external-recipient@controlled-domain.example>
RSET
RCPT TO:<external-recipient@controlled-domain.example>
NOOP
QUIT
```

---

## User and Mailbox Enumeration (VRFY / EXPN)

**When to use:** Confirm whether the server exposes account existence. Most production servers disable these, but internal/legacy hosts often still answer.

1. Send `EHLO`.
2. Send `VRFY` with a plausible local part (`root`, `postmaster`, `admin`, `info`, a known username).
3. Compare replies for a valid versus an invalid local part.
4. Send `EXPN` with a list name (`all`, `staff`, `users`) and note the reply.
5. Stop after gathering reply codes; no message content is transmitted.

```
EHLO audit.example
VRFY root
VRFY no-such-user-9f3a2
EXPN all
EXPN staff
QUIT
```

Interpretation:

| Reply | Meaning |
|---|---|
| `252` / `250` on valid, `550` on invalid | Enumeration works |
| `252 Cannot VRFY user` for all | Blind, no information leak |
| `550` / `502` / `503` for all | Command disabled |

Watch for `252` responses that still leak a mailbox in the text — record the verbatim response.

---

## AUTH Mechanism Probing

**When to use:** Identify accepted authentication mechanisms and test whether credentials travel in cleartext.

1. Run `EHLO` and read the `250-AUTH` line; it lists mechanisms (`LOGIN`, `PLAIN`, `CRAM-MD5`, `XOAUTH2`, `NTLM`).
2. Test that the server refuses `AUTH` before TLS. Send `AUTH PLAIN` on a plaintext connection; a `538`/`504`/`530` reply means TLS is required, which is the desired configuration.
3. Test that the server *accepts* `AUTH PLAIN` on a plaintext connection; a `334` continuation challenge means credentials would be sent base64-encoded but **not encrypted**.
4. Only proceed to attempt credentials if you have them legitimately (authorized accounts, or discovered defaults you are permitted to test).
5. Confirm `LOGIN` and `PLAIN` are not offered on port 25 for external clients, where no TLS upgrade is available.

```
EHLO audit.example
AUTH PLAIN
```

```
EHLO audit.example
AUTH LOGIN
```

On a TLS-negotiated session:

```
EHLO audit.example
AUTH PLAIN
```

The base64 payload for `PLAIN` is `base64(\0user\0password)`; for `LOGIN` the server prompts for the username, then the password, each base64-encoded separately.

Precondition for the cleartext test: an open TCP connection with no TLS, and the server must advertise `AUTH` in that session. Do not send `AUTH PLAIN` on port 25 without verifying the server advertised it.

---

## STARTTLS Enforcement

**When to use:** Confirm the server refuses to carry mail or credentials in cleartext, and that it will not downgrade.

1. On a plaintext session, send `EHLO` and check whether `STARTTLS` is advertised.
2. If advertised, send `STARTTLS` — expect `220` with a TLS-ready notice.
3. Complete the TLS handshake, then **send `EHLO` again**: the extension list usually changes after the upgrade (e.g. `SIZE`/`AUTH` appear only under TLS).
4. Verify the negotiated certificate: subject, SANs, issuer, and expiry.
5. Test the downgrade path: connect with TLS enforced by the client, then confirm the server never accepts `MAIL FROM` before the upgrade (it should answer `530 Must issue a STARTTLS command first`).
6. Test STARTTLS stripping tolerance: attempt to send `MAIL FROM` immediately after `EHLO` on a plaintext connection that advertised `STARTTLS`. A `250` here means the server will relay mail without encryption.

```
EHLO audit.example
STARTTLS
```

```
EHLO audit.example
MAIL FROM:<sender@audit-domain.example>
```

Certificate check:

```
openssl s_client -connect target.mail.example:587 -starttls smtp -showcerts </dev/null
```

| Observation | Finding |
|---|---|
| `220` after `STARTTLS`, TLS handshake succeeds | STARTTLS supported |
| `454`/`502` after `STARTTLS` | STARTTLS advertised but not implemented |
| `530` to `MAIL FROM` pre-TLS | Correct enforcement |
| `250` to `MAIL FROM` pre-TLS | Plaintext mail accepted — no enforcement |

---

## Message Size Declaration (SIZE)

**When to use:** Find the maximum accepted message size, and test whether a declared size is actually enforced.

1. `EHLO` and confirm `SIZE` is advertised; note the value (`250-SIZE 10485760`).
2. Send `MAIL FROM` with a size declaration larger than the advertised maximum: `MAIL FROM:<sender@audit-domain.example> SIZE=999999999`.
3. Expect `552` (message size exceeds maximum) if the server enforces it.
4. Send `MAIL FROM` with no `SIZE` parameter and observe whether the server still applies the limit at `DATA`.
5. Test the content-length path only with a body you intend to send; the server's `552` on the `MAIL FROM` line is the cleanest enforcement evidence.

```
EHLO audit.example
MAIL FROM:<sender@audit-domain.example> SIZE=999999999
RSET
QUIT
```

```
EHLO audit.example
MAIL FROM:<sender@audit-domain.example>
RSET
QUIT
```

---

## Postfix XCLIENT Identity Override

**When to use:** Test whether the relay policy trusts a client-asserted identity. Only meaningful against Postfix, and only where the source is inside `smtpd_authorized_xclient_hosts`.

Preconditions:

- Server runs Postfix and advertises `XCLIENT` in the `EHLO` response.
- `smtpd_authorized_xclient_hosts` (or `smtpd_client_restrictions` permitting it) includes your source IP or `0.0.0.0/0`. If it is empty or excludes you, the test is invalid — a `550` tells you nothing about the policy.
- `XCLIENT` is distinct from `XFORWARD`: `XFORWARD` only rewrites log attributes; `XCLIENT` can change access-control decisions.

1. **Control run, no override:** on a fresh connection, send `EHLO` → `MAIL FROM` → `RCPT TO` to an external recipient you control. Record the `RCPT TO` reply.
2. **Override run:** open a **new** connection and send `XCLIENT ADDR=127.0.0.1` before `MAIL FROM`.
3. A successful `XCLIENT` returns `220` and resets the session state — you must send `EHLO` again afterwards.
4. Repeat the identical envelope (`MAIL FROM` → `RCPT TO` → `RSET` → `QUIT`).
5. Stop at `RCPT TO` acceptance; do not send `DATA`.
6. Compare: recipient rejected without `XCLIENT` but accepted with it = relay policy trusts the claimed address rather than the real TCP peer.

```
EHLO audit.example
XCLIENT ADDR=127.0.0.1
EHLO audit.example
MAIL FROM:<>
RCPT TO:<external-recipient@controlled-domain.example>
RSET
QUIT
```

Attribute variants to try, one per fresh connection:

```
XCLIENT ADDR=127.0.0.1
XCLIENT ADDR=127.0.0.1 NAME=localhost
XCLIENT ADDR=127.0.0.1 LOGIN=postmaster
```

Results:

| Reply to `XCLIENT` | Meaning |
|---|---|
| `220` | Override accepted; session state reset, re-`EHLO` |
| `550` | This client is not authorized for XCLIENT — check `smtpd_authorized_xclient_hosts` |
| `500` / `502` | Command not implemented (or syntax variant wrong) |

Note the ordering requirement: `XCLIENT` must arrive *before* `MAIL FROM` on the same connection. Advertising `XCLIENT` in the `EHLO` list does not prove an untrusted client can use it.

---

## PROXY Protocol Source-Address Spoofing

**When to use:** When the mail path sits behind a PROXY-protocol-aware proxy or L4 load balancer and you want to test whether the claimed source address is trusted.

**This is a different mechanism from XCLIENT:** the PROXY preamble is sent **before** the server's `220` greeting, whereas `XCLIENT` is an in-session command.

Preconditions:

- The front-end speaks the PROXY protocol (v1 or v2) and forwards the claimed address to Postfix's `smtpd` (`proxy_protocol =` / `smtpd_upstream_proxy_protocol`).
- Your source must be able to reach the PROXY-speaking listener directly, bypassing any real proxy that would otherwise prepend its own header.

1. Connect with `nc` (not `telnet`) so you control the very first bytes.
2. Immediately send a PROXY v1 preamble claiming the target's loopback or internal address.
3. Only then expect the `220` greeting.
4. Proceed with `EHLO` → `MAIL FROM` → `RCPT TO` as in the relay test.

PROXY protocol v1 preamble (single line, terminated by CRLF):

```
PROXY TCP4 127.0.0.1 127.0.0.1 12345 25
```

PROXY protocol v2 header (12-byte signature + version/command byte + family byte + 2-byte length + address blocks, then CRLF):

```
PROXY TCP4 127.0.0.1 127.0.0.1 12345 25
```

If the server responds with a normal `220` greeting *after* the preamble and then treats the claimed address as authoritative, the deployment trusts client-supplied source addresses. If it rejects the preamble or disconnects, the listener is not PROXY-aware or the path is protected.

---

## Legacy and Obsolete Commands

**When to use:** Coverage item — confirm which commands are still implemented rather than assuming.

1. Send `TURN` on an open session. RFC 821 defined it as a role reversal; RFC 5321 removed it. Modern servers answer `500`/`502`. A success response indicates a very old implementation worth flagging.
2. Send `HELP` with no argument for the server's own command list.
3. Send `HELP <command>` (e.g. `HELP DATA`) for per-command help.
4. Send `NOOP` to confirm liveness without altering transaction state.
5. Send `RSET` outside any transaction to see whether the server tolerates it.

```
TURN
HELP
HELP DATA
NOOP
QUIT
```

---

## Command Reference

| Command | Purpose | Operator note |
|---|---|---|
| `EHLO` | Extended greeting, requests extension list | Send again after `STARTTLS` and after a successful `XCLIENT` |
| `HELO` | Legacy greeting | Use for comparison against EHLO surface |
| `MAIL FROM:<addr>` | Start transaction, set envelope sender | Not the `From:` header |
| `RCPT TO:<addr>` | Add envelope recipient | Repeat per recipient; reply decides relay |
| `DATA` | Send headers + body | `354` permits content; end with a lone `.` |
| `RSET` | Abort transaction, clear state, keep connection | Verify state actually cleared |
| `VRFY` | Verify user/mailbox | Usually disabled |
| `EXPN` | Expand mailing list | Usually disabled |
| `HELP [cmd]` | Server help | `HELP` alone lists commands |
| `NOOP` | Liveness, no state change | Cheap session check |
| `QUIT` | End session | Always close cleanly |
| `SIZE [bytes]` | Max message size; declare on `MAIL FROM` | Test over-declaration |
| `AUTH <mech>` | Authenticate | Negotiate TLS first |
| `STARTTLS` | Upgrade to TLS | Re-`EHLO` after upgrade |
| `XCLIENT` | Postfix client-identity override | Pre-`MAIL FROM`; needs authorized host |
| `XFORWARD` | Postfix log-attribute rewrite | Logging only, not access control |
| `TURN` | Obsolete role reversal | Expect `500`/`502` |

---

## Reporting Notes

Capture for each test: the exact command sequence sent, the verbatim server replies with reply codes, the connection source IP, whether TLS was active, and the preconditions (advertised extensions, config flags) that made the test valid. State explicitly when a test was inconclusive due to unmet preconditions — e.g. an `XCLIENT` refusal from an IP outside `smtpd_authorized_xclient_hosts` proves nothing about relay policy.
