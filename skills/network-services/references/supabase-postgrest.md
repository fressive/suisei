# Supabase & PostgREST — Operational Field Playbook

## Triage: Confirm PostgREST Behind the Application

**When to use:** Any target where you suspect a REST API over Postgres, or any Supabase project (`https://<project_ref>.supabase.co/rest/v1/`).

PostgREST errors are JSON objects with `code`, `message`, `details`, `hint`. The `code` is a PostgreSQL SQLSTATE or a PostgREST code.

| Code family | Meaning | Typical trigger |
|---|---|---|
| `PGRST1xx` | Request error | Malformed filter syntax (your input reached the filter parser) |
| `PGRST2xx` | Schema cache error | Unknown table, column, or relationship |
| `PGRST3xx` | JWT error | Token absent, malformed, or rejected |
| SQLSTATE (e.g. `42P01`) | Postgres error | Passed through from the database |

Actions:
1. Send a deliberately malformed filter to every candidate JSON API (even one you believe is a custom backend). Look for a `PGRST1xx` code in the response body.
2. Confirm the code family before trusting the response shape — a `PGRST1xx` from a non-PostgREST API still proves your input reaches a PostgREST query.
3. Grep client assets for `/rest/v1/` requests and for `supabase-js` query builders (`.from(`, `.select(`, `.filter(`, `.or(`, `.rpc(`).
4. Record the effective role used by each caller path before attempting anything else: anon key only, user access token (JWT), or service-role/secret key.

```
GET /people?age=gte.18&student=is.true
```

## PostgREST Filter Syntax Reference

**When to use:** You need to know what a raw filter string may legally contain before crafting or auditing one.

| Construct | Form | Notes |
|---|---|---|
| Filter | `column=operator.value` | Multiple filters combine with `AND` |
| Disjunction | `or=(...)` | Boolean OR over terms |
| Grouping | `and(...)`, `not.and(...)` | Nested logical expressions |
| Column selection | `select=` | Chooses returned columns |
| Sorting | `order=` | |
| Pagination | `limit=` | |
| Embedding | `select=*,related_table(*)` | Related rows via foreign keys |

```
GET /people?or=(age.lt.18,age.gt.21)
GET /people?last_name=like(any).{O*,P*}
GET /films?select=title,directors(id,last_name)
```

## Raw Filter-String Injection in supabase-js

**When to use:** Source review shows the application builds a PostgREST filter string by interpolating user input.

Preconditions: application uses `supabase-js` and interpolates untrusted input into `.or()`, `.filter()`, or `.not()`.

Most `supabase-js` filter methods take column and value as separate arguments (safe by default). `.or()` is used as-is in PostgREST syntax. The `.filter()` and `.not()` **operator** and **value** arguments are also used as-is — the developer must validate any untrusted query fragments.

Injectable pattern:

```
supabase.from('items').select('*').or(`title.ilike.*${q}*,description.ilike.*${q}*`)
```

PostgREST parses the string after interpolation, so `,` `(` `)` and `.` in `q` change the structure of the logical expression.

Actions:
1. Confirm reachability by injecting an invalid term and reading the error class.
2. Broaden a mutable logical expression. A new term changes an application predicate **only when that restriction is built in the same raw expression**. Filters added separately remain combined with `AND`; database privileges and RLS still apply.
3. Build a boolean oracle on a non-returned column to leak it character by character (see the Oracle Extraction section below).
4. Re-verify the request's role context — anon vs user JWT vs service role — because RLS may be the only remaining barrier.

### Operator Injection in `.filter(column, operator, value)`

**When to use:** User input reaches the operator argument.

When the operator comes from user input in `.filter(column, operator, value)`, substitute `neq`, `gt`, `not.is`, or `like` to match rows the developer did not intend to return.

### Confirmation Payload

Injecting an invalid term yields a `PGRST1xx` parse error, proving the input reaches the filter syntax. Do this before any data-extraction attempt so you know the sink is real.

## Query-String Pollution in Backend-Built PostgREST URLs

**When to use:** A backend or edge function constructs the PostgREST URL by string concatenation instead of parameter encoding.

Preconditions: server-side code builds the URL; the input value is appended without URL encoding.

```
// owner comes from the session, q from the user
const url = `${SUPABASE_URL}/rest/v1/items?owner=eq.${owner}&name=ilike.*${q}*`;
```

If `q` is not URL-encoded, `&` adds new parameters. This is server-side parameter pollution with powerful parameters. Extra filters are combined with `AND`, so they cannot remove a filter the backend always adds — the impact comes from *other* parameters.

Actions:
1. Determine whether the input value is appended without URL encoding. Distinguish raw concatenation from an encoded value by observing whether an extra query parameter appears or a PostgREST parse error is returned. A literal `%26` in the final URL is **not** a parameter separator.
2. Test the parameter-injection payloads below.

| Injected parameter | Effect | Limit |
|---|---|---|
| `&select=*` | Changes selected columns when the backend forwards the PostgREST response | |
| `&select=*,users(*)` | Requests related rows via embedding | Subject to database privileges and RLS |
| `&secret=like.a*` | Boolean oracle on a column omitted from the response | Requires the active role may filter on it |
| `&order=`, `&limit=` | Changes which rows are returned | |
| `&order=invalid` | Returns `PGRST1xx`, confirming injection | |
| `?` in operator/column position, value `gt.0` or `not.is.null` | Matches every row | Only when your input lands in the operator or column position |

3. Escalate by checking the credential the backend uses (next section) — impact is highest when the request runs as `service_role`.

## Role and Credential Context

**When to use:** Before interpreting any result, establish which database role performed the query.

| Credential used by the caller | Effective role | RLS |
|---|---|---|
| Public/anon key only | `anon` | RLS applies |
| User access token (JWT) | that user | That user's RLS policies apply |
| Supabase secret key / legacy `service_role` key, no user access token | `service_role` | Bypasses RLS |

Impact grows when a backend calls PostgREST with a secret key or legacy `service_role` key and no user access token: the request runs as `service_role`, which bypasses RLS. If the backend returns the PostgREST response directly, its application-level filters may be the remaining tenant boundary. A user access token instead applies that user's RLS policies.

Actions:
1. Identify the credential the backend uses — check config, env, edge function secrets, and server bundle for `service_role`/secret key use.
2. Determine whether a user access token is forwarded alongside it.
3. When `service_role` is used, re-test every "blocked" payload: RLS is not holding the boundary.
4. Report findings with the role context attached; "RLS bypassed" and "app filter bypassed" are distinct severities.

## Oracle Extraction on Hidden Columns

**When to use:** You have a confirmed injectable filter and need to read a column that is not returned in the response.

Terms like `secret.like.a*` match only when the hidden value starts with that prefix, so the number of returned rows leaks it character by character.

Actions:
1. Pick a boolean oracle that changes the row count, not the returned columns: `hidden_col.like.<prefix>*`.
2. Iterate over the character set of the first position, comparing returned row counts against a control term that matches nothing.
3. Confirm each candidate with a distinguishing prefix test before advancing to the next position.
4. Watch for rate limits, query timeouts, and audit logging on large enumeration.
5. Keep the oracle inside the filter the application already builds; if the injected term is `AND`-ed with an unrelated filter, the count may be 0 regardless of the hidden value — re-verify the expression structure.

## Callable RPC Functions

**When to use:** You need to test authorization on exposed Postgres functions.

Preconditions: the active role has `EXECUTE` on the function.

PostgREST exposes functions in an API schema under `/rpc/<function_name>`. A read-only function can be called with `GET`; `POST` passes a JSON object whose keys are function arguments. A `SECURITY DEFINER` function runs with its owner's privileges — it can cross the caller's RLS boundary when its owner can bypass RLS or otherwise access data the caller cannot. The function's own authorization checks still matter.

Actions:
1. Enumerate exposed resources via the OpenAPI document and inspect its function paths; cross-check candidate RPC names against frontend calls.
2. With the public key or a low-privilege test account, compare a function's result against direct access to the same data.
3. For a read-only function, request only a known test record and compare `anon`, user A, and user B.
4. For a mutating function, use a disposable record: check whether changing its owner or target identifier lets user B affect user A's record.
5. Do not treat a successful response as proof of an authorization gap — confirm the returned data or the actual state change.
6. Repeat every test with the same role the application actually uses, since a gap under `anon` may not exist under a user JWT, and vice versa.

```
curl -i "https:// .supabase.co/rest/v1/rpc/ ?record_id= " \
-H "apikey: " -H "Authorization: Bearer "
```

## Reporting Checklist

| Item | Record |
|---|---|
| Sink type | `.or()` / `.filter()` operator / `.filter()` value / `.not()` / raw URL concat |
| Confirmation | `PGRST1xx` parse error, or added parameter observed |
| Effective role | `anon` / user JWT / `service_role` |
| RLS bypassed | yes / no |
| App-level filter bypassed | yes / no |
| Data exposed | columns, row counts, embedding paths |
| Replication | direct API call vs backend-mediated only |

For attacks against the PostgreSQL server itself rather than the Data API, pivot to dedicated PostgreSQL pentesting material.
