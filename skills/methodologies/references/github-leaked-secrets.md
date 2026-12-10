# GitHub Leaked Secrets — Field Playbook

## Scope and preconditions

**When to use:** You hold a written scope naming a GitHub org, a set of repos, or a target domain; you need to find leaked credentials in public or private-but-visible code, history, PR refs, gists, wikis, or Actions artifacts.

Preconditions checklist before running any scan:

| Requirement | Detail |
|---|---|
| Authorization | Explicit written scope covering the org/repos/gists. Self-authored or open-source repos only without scope. |
| Token | PAT with `repo` (private repos), `read:org`, `gist`, `workflow` scopes for Actions logs. Expiry-aware. |
| Tooling | `trufflehog` v3+, `gitleaks` v8.18+ (v3 syntax below is deprecated), `gh` CLI authenticated, `jq`. |
| Network | Outbound HTTPS to `api.github.com`, `gist.github.com`, `github.com`. |
| Disk | Full history clones can be large; shallow clones miss history. |
| Rate limits | `gh api` and code search are rate limited; org-wide loops need `--limit 1000` paging awareness. |

Set the token once:

```bash
export GITHUB_TOKEN=<pat>
gh auth status
```

## Tool selection

**When to use:** Choosing which scanner to run for a given surface. All are general-purpose; none require patching.

| Tool | Surface | Live verification | Notes |
|---|---|---|---|
| TruffleHog v3 | GitHub org/repos, issues, PRs, gists, wikis, git repos, filesystems | Yes — `--results=verified` | Best first pass for GitHub-native surfaces. |
| Gitleaks | Git history, working directories, archives | No (entropy/detection only) | Fastest local bulk scan; parse `git log -p --all`. |
| ggshield (GitGuardian) | Files, repos, Docker images; local or CI | Partial | Fits pre-commit/CI pipelines. |
| Nosey Parker | Local dirs/repos | No | **Archived**, replaced by Titus. Existing installs still work. |
| RExpository, gitGraber, detect-secrets, git-secrets, gittyleaks, GitDorker, github-dorks | Narrower/legacy | Varies | Use only if already installed. |
| shhgit, gitrob, git-all-secrets | — | — | Unmaintained/archived; do not deploy. |

**Note:** Prefer scanners that parse `git log -p --all` so secrets removed in later commits still surface.

## Programmatic org-wide scanning

**When to use:** You need coverage of every repository in an organization, including wikis, comments, and gists, in one pass.

1. Install and verify TruffleHog v3 (v3 CLI syntax; `trufflehog --version`).
2. Export the token (see above).
3. Run the org scan with verification and all comment/wiki surfaces enabled:

```bash
export GITHUB_TOKEN=
trufflehog github --org Target --results=verified \
--include-wikis --issue-comments --pr-comments --gist-comments
```

4. Add `--since-commit` / `--branch` to scope to a date window or single branch if volume is too high.
5. Triage output by `Detector Name` + `Verified` flag. Verified credentials are immediate findings; unverified are candidates requiring manual validation.

## Gitleaks across org repositories

**When to use:** TruffleHog coverage is insufficient (rate limits, transient API errors), or you need a local, re-runnable artifact of every repo's current tree.

1. Enumerate all repos with URLs.
2. Clone shallow and scan each tree.
3. Failures are logged, not fatal.

```bash
gh repo list Target --limit 1000 --json nameWithOwner,url \
| jq -r '.[].url' | while read -r r; do
tmp=$(mktemp -d); git clone --depth 1 "$r" "$tmp" && \
gitleaks dir -v "$tmp" || true; rm -rf "$tmp";
done
```

4. For history coverage, clone full and use `gitleaks git` instead of `gitleaks dir` (see below).
5. To cover archives (release assets, tarballs), use `gitleaks dir` with bounded archive depth:

```bash
gitleaks dir -v --max-archive-depth 1 ./downloads
```

## Nosey Parker over a mono checkout

**When to use:** An existing Nosey Parker install is already trusted in your environment (it is archived; Titus is the successor).

1. Clone target repos beneath a single directory (e.g. `./org`).
2. Scan into a datastore.
3. Produce the report from the datastore.

```bash
# after cloning many repos beneath ./org
noseyparker scan --datastore np.db org/ && noseyparker report --datastore np.db
```

4. Treat the datastore as sensitive: it contains candidate secret material.

## ggshield quick scans

**When to use:** Scanning the current working tree, a single repo's full history, or a container image; or wiring a scan into CI.

1. Scan the working tree recursively.
2. Scan the repo's full git history.
3. Scan a container image if one is in scope.

```bash
# current working tree
ggshield secret scan path -r .
# full git history of a repo
ggshield secret scan repo
```

## Pull-request refs and Gist revision history

**When to use:** A repo looks clean but the contributor or owner removed a secret. Normal clones do not fetch `refs/pull/<n>/head`, so `git log --all` misses commits reachable only via PR refs — and those refs survive fork deletion and branch history rewrites.

1. Fetch a specific PR head into a local ref.
2. Or fetch every advertised PR head when the extra bandwidth is justified.
3. Rescan the local commit patches with Gitleaks after fetching (it reads `git log -p`).

```bash
git fetch origin 'refs/pull/123/head:refs/remotes/origin/pr/123'
# Or fetch every advertised PR head:
git fetch origin '+refs/pull/*/head:refs/remotes/origin/pr/*'
gitleaks git -v --log-opts="--all" .
```

4. For a Gist: it is a git repository with revision history. Clone it and scan all revisions, not just the current file view.

```bash
git clone https://gist.github.com/GIST_ID.git
gitleaks git -v --log-opts="--all" GIST_ID
```

## Where secrets leak in GitHub

**When to use:** Deciding which surfaces to cover beyond the default branch. Each row needs a distinct action.

| Surface | Coverage gap | Action |
|---|---|---|
| Default branch | Covered by Code Search index | Dork sweep (below) |
| Non-default branches, tags | Not in Code Search index | Clone and scan with `gitleaks git --log-opts="--all"` |
| Full git history | Search indexes current files only | `gitleaks git -v --log-opts="--all" .` / `trufflehog git` |
| Issues, PRs, comments, descriptions | Not code-indexed | TruffleHog `--issue-comments --pr-comments` |
| PR refs (`refs/pull/*/head`) | Not fetched by default | `git fetch origin '+refs/pull/*/head:...'` then rescan |
| Actions workflow logs | Secret redaction is not guaranteed; requires read access | View/download logs and artifacts per repo |
| Actions artifacts | Contains build-time output | Download artifacts, scan with `gitleaks dir` |
| Wikis | Not code-indexed | `--include-wikis` |
| Release assets | Not code-indexed | Download and scan with `--max-archive-depth` |
| Gists | Not code-indexed | `--gist-comments`; clone for revision history |

## Search-engine limits and fallback rules

**When to use:** Before trusting a clean code-search result as "no secrets present".

1. GitHub's Code Search UI supports **regex**; the REST/API path (including `gh search code`) uses the legacy engine with **no regex**. Use the UI for regex queries.
2. GitHub search excludes files above its documented size limit and is explicitly not exhaustive.
3. Fallback: clone and scan locally with a secrets scanner for every in-scope repo, every branch, and every reachable commit.
4. Treat "no search hits" as a lead, not a clearance.

## Modern token prefixes for targeted dorks

**When to use:** Building narrow, high-signal queries for current credential formats instead of broad keyword noise.

| Provider | Prefixes / markers |
|---|---|
| GitHub | `ghp_` `gho_` `ghu_` `ghs_` `ghr_` `github_pat_` |
| Slack | `xoxb-` `xoxp-` `xoxa-` `xoxs-` `xoxc-` `xoxe-` |
| AWS | `AWS_ACCESS_KEY_ID` `AWS_SECRET_ACCESS_KEY` `aws_session_token` |
| GCP | `GOOGLE_API_KEY` `AIza` |
| Azure | `AZURE_TENANT_ID` `AZURE_CLIENT_SECRET` |
| LLM providers | `OPENAI_API_KEY` `ANTHROPIC_API_KEY` |

## Dork library

**When to use:** Running manual searches when API-driven scanning is unavailable, rate-limited, or when you want to hunt for specific file types and org-scoped leaks.

1. Open the GitHub Code Search UI (not `gh search code`) and paste one query at a time.
2. Replace `Target` in the org-scoped queries with the real org name.
3. Prefix- and file-scoped dorks first (highest signal), then broad keyword dorks.

### Keyword dorks

```
".mlab.com password"
"access_key"
"access_token"
"amazonaws"
"api.googlemaps AIza"
"api_key"
"api_secret"
"apidocs"
"apikey"
"apiSecret"
"app_key"
"app_secret"
"appkey"
"appkeysecret"
"application_key"
"appsecret"
"appspot"
"auth"
"auth_token"
"authorizationToken"
"aws_access"
"aws_access_key_id"
"aws_key"
"aws_secret"
"aws_token"
"AWSSecretKey"
"bashrc password"
"bucket_password"
"client_secret"
"cloudfront"
"codecov_token"
"config"
"conn.login"
"connectionstring"
"consumer_key"
"credentials"
"database_password"
"db_password"
"db_username"
"dbpasswd"
"dbpassword"
"dbuser"
"dot-files"
"dotfiles"
"encryption_key"
"fabricApiSecret"
"fb_secret"
"firebase"
"ftp"
"gh_token"
"github_key"
"github_token"
"gitlab"
"gmail_password"
"gmail_username"
"herokuapp"
"internal"
"irc_pass"
"JEKYLL_GITHUB_TOKEN"
"key"
"keyPassword"
"ldap_password"
"ldap_username"
"login"
"mailchimp"
"mailgun"
"master_key"
"mydotfiles"
"mysql"
"node_env"
"npmrc _auth"
"oauth_token"
"pass"
"passwd"
"password"
"passwords"
"pem private"
"preprod"
"private_key"
"prod"
"pwd"
"pwds"
"rds.amazonaws.com password"
"redis_password"
"root_password"
"secret"
"secret.password"
"secret_access_key"
"secret_key"
"secret_token"
"secrets"
"secure"
"security_credentials"
"send.keys"
"send_keys"
"sendkeys"
"SF_USERNAME salesforce"
"sf_username"
"site.com" FIREBASE_API_JSON=
"site.com" vim_settings.xml
"slack_api"
"slack_token"
"sql_password"
"ssh"
"ssh2_auth_password"
"sshpass"
"staging"
"stg"
"storePassword"
"stripe"
"swagger"
"testuser"
"token"
"x-api-key"
"xoxb "
"xoxp"
```

### Extension-scoped dorks

```
[WFClient] Password= extension:ica
extension:avastlic "support.avast.com"
extension:bat
extension:cfg
extension:env
extension:exs
extension:ini
extension:json api.forecast.io
extension:json googleusercontent client_secret
extension:json mongolab.com
extension:pem
extension:pem private
extension:ppk
extension:ppk private
extension:properties
extension:sh
extension:sls
extension:sql
extension:sql mysql dump
extension:sql mysql dump password
extension:yaml mongolab.com
extension:zsh
```

### Filename-scoped dorks

```
filename:.bash_history
filename:.bash_history DOMAIN-NAME
filename:.bash_profile aws
filename:.bashrc mailchimp
filename:.bashrc password
filename:.cshrc
filename:.dockercfg auth
filename:.env DB_USERNAME NOT homestead
filename:.env MAIL_HOST=smtp.gmail.com
filename:.esmtprc password
filename:.ftpconfig
filename:.git-credentials
filename:.history
filename:.htpasswd
filename:.netrc password
filename:.npmrc _auth
filename:.pgpass
filename:.remote-sync.json
filename:.s3cfg
filename:.sh_history
filename:.tugboat NOT _tugboat
filename:_netrc password
filename:apikey
filename:bash
filename:bash_history
filename:bash_profile
filename:bashrc
filename:beanstalkd.yml
filename:CCCam.cfg
filename:composer.json
filename:config
filename:config irc_pass
filename:config.json auths
filename:config.php dbpasswd
filename:configuration.php JConfig password
filename:connections
filename:connections.xml
filename:constants
filename:credentials
filename:credentials aws_access_key_id
filename:cshrc
filename:database
filename:dbeaver-data-sources.xml
filename:deployment-config.json
filename:dhcpd.conf
filename:dockercfg
filename:environment
filename:express.conf
filename:express.conf path:.openshift
filename:filezilla.xml
filename:filezilla.xml Pass
filename:git-credentials
filename:gitconfig
filename:global
filename:history
filename:htpasswd
filename:hub oauth_token
filename:id_dsa
filename:id_rsa
filename:id_rsa or filename:id_dsa
filename:.idea14.key
filename:known_hosts
filename:logins.json
filename:makefile
filename:master.key path:config
filename:netrc
filename:npmrc
filename:pass
filename:passwd path:etc
filename:pgpass
filename:prod.exs
filename:prod.exs NOT prod.secret.exs
filename:prod.secret.exs
filename:proftpdpasswd
filename:recentservers.xml
filename:recentservers.xml Pass
filename:robomongo.json
filename:s3cfg
filename:secrets.yml password
filename:server.cfg
filename:server.cfg rcon password
filename:settings
filename:settings.py SECRET_KEY
filename:sftp-config.json
filename:sftp-config.json password
filename:sftp.json path:.vscode
filename:shadow
filename:shadow path:etc
filename:spec
filename:sshd_config
filename:token
filename:tugboat
filename:ventrilo_srv.ini
filename:WebServers.xml
filename:wp-config
filename:wp-config.php
filename:zhrc
```

### Org-, language-, and path-scoped dorks

```
HEROKU_API_KEY language:json
HEROKU_API_KEY language:shell
HOMEBREW_GITHUB_API_TOKEN language:shell
jsforce extension:js conn.login
language:yaml -filename:travis
msg nickserv identify filename:config
org:Target "AWS_ACCESS_KEY_ID"
org:Target "list_aws_accounts"
org:Target "aws_access_key"
org:Target "aws_secret_key"
org:Target "bucket_name"
org:Target "S3_ACCESS_KEY_ID"
org:Target "S3_BUCKET"
org:Target "S3_ENDPOINT"
org:Target "S3_SECRET_ACCESS_KEY"
path:sites databases password
private -language:java
PT_TOKEN language:bash
SECRET_KEY_BASE=
shodan_api_key language:python
WORDPRESS_DB_PASSWORD=
xoxp OR xoxb OR xoxa
```

### Loose target names and generic secret phrases

```
s3.yml
.exs
beanstalkd.yml
deploy.rake
.sls
AWS_SECRET_ACCESS_KEY
API KEY
API SECRET
API TOKEN
ROOT PASSWORD
ADMIN PASSWORD
GCP SECRET
AWS SECRET
"private" extension:pgp
```
