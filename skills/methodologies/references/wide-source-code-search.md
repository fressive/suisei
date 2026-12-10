# Wide Source Code Search — Field Playbook

## Objective

Enumerate public code-search platforms, pivot an org/company name into repositories, and mine repositories for leaked credentials, vulnerable patterns, and infrastructure fingerprinting without cloning everything.

## Platform Selection

| Platform | Query modes | Qualifiers | Scope caveats | Use when |
|---|---|---|---|---|
| GitHub Code Search | regex, boolean | `repo:`, `org:`, `user:`, `path:`, `language:`, `symbol:`, `content:`, `is:` | Default branch only | Fast org-wide recon; first stop for GitHub-hosted orgs |
| GitLab Exact Code Search (Zoekt) | exact, regex | `file:`, `lang:`, `repo:`, `sym:` | Default branch only; files < 1 MB and < 20,000 trigrams | GitLab-hosted code; skip large/minified files |
| GitLab Advanced Search | boolean | global | Covers code, comments, commits, MRs, wikis | Fallback when exact search misses or when comments/wikis matter |
| Sourcegraph | regex, boolean, symbol, repo/file/language, branch/commit, diff, commit-message | `type:diff`, `type:commit` | Structural search disabled by default + perf-limited | Branch/commit/diff pivots without cloning; use `type:diff`/`type:commit` for deleted strings |
| Sourcebot (self-hosted) | regex, symbol, filtered | `rev:` for extra branches/tags | Default branch indexed unless configured otherwise; `rev:` only works if you control the index | Regex/symbol search with multi-branch index under your control |
| SearchCode | boolean, regex, structural | file/symbol retrieval | Coverage varies | Secondary engine for structural/file retrieval |
| Grep.app | content, file, path | — | GitHub corpus (~1M repos) | Cross-org lookups when GitHub org scope unknown |

## Core Search Capabilities to Exploit

- **Regex**: token formats, URL schemes, dangerous call names, multiline fragments.
- **Path filters**: jump straight to high-value files.
- **Language filters**: separate application code from IaC and pipelines.
- **Symbol-aware**: enumerate handlers, auth middleware, webhook consumers, dangerous helpers, classes/methods.
- **Boolean**: `NOT path:test`, `NOT is:generated`, `NOT is:vendored`, `foo OR bar`.
- **Revision/diff**: recover deleted strings, follow security-relevant changes, inspect non-default branches/tags.

### High-value path filters

```
.github/workflows/
.github/actions/
terraform/
helm/
.devcontainer/
.gitlab-ci.yml
azure-pipelines.yml
cloudbuild.yaml
Jenkinsfile
buildkite*
atlantis.yaml
terragrunt.hcl
helmfile.yaml
skaffold.yaml
argocd*
.env
values.yaml
secrets.*
credentials.*
Dockerfile
nginx.conf
action.yml
action.yaml
devcontainer-feature.json
install.sh
```

## Step-by-Step: Indexed Platform Sweep

**When to use:** target org name is known; you need repo inventory, code families, and fast leak triage.

1. Start from the org/owner name. List repos, owners, and high-signal paths before searching contents.
2. Pivot into high-signal locations instead of generic `password`/`secret` strings.
3. Search for **attack surface**, not only credentials:
   - CI/CD workflows, reusable workflows, composite actions, deployment scripts
   - Dev Container / Codespaces bootstrap files and custom features
   - Terraform / Helm / Kubernetes manifests
   - SSO / OIDC / SAML integrations
   - Internal URLs, staging hosts, admin panels, message brokers, callback endpoints
   - Dangerous code paths (`exec`, template rendering, SSRF fetchers, deserializers, ZIP extraction, YAML loaders)
4. If results are thin, escalate to a second platform with different index (GitHub + Grep.app; GitLab exact + advanced).
5. Record every repo, path, line, and secret value found as structured findings; do not re-search the same org on a second engine unless a different index coverage is required.

## High-Signal Query Set

**When to use:** adapt syntax to target platform; GitHub qualifiers shown, translate for GitLab/Sourcegraph/Sourcebot.

```
org:target path:.github/workflows ("pull_request_target" OR "workflow_run" OR "ACTIONS_STEP_DEBUG")
org:target (path:terraform OR path:helm OR language:HCL OR language:YAML) ("role_arn" OR "assume_role" OR "client_secret" OR "access_key")
org:target ("BEGIN PRIVATE KEY" OR "ghp_" OR "github_pat_" OR "AIza" OR "xoxb-")
org:target (path:.env OR path:values.yaml OR path:application-prod OR path:credentials)
org:target path:.github/workflows ("pull_request_target" OR "workflow_run" OR "workflow_call" OR "secrets: inherit" OR "id-token: write" OR "self-hosted")
org:target path:.github/workflows ("uses:" AND NOT /@[0-9a-f]{40}/)
org:target (path:.devcontainer OR path:devcontainer.json) ("remoteEnv" OR "containerEnv" OR "initializeCommand" OR "postCreateCommand" OR "mounts")
org:target ("devcontainer-feature.json" OR "install.sh") ("curl " OR "wget " OR "docker.sock" OR "sudo ")
org:target ("internal" OR "corp" OR "staging") ("https://" OR "ssh://") NOT path:test
```

## Priority File Triage

### GitHub Actions workflows

**When to use:** CI/CD attack-surface review in a GitHub org.

Preconditions: repo list from `gh repo list` or code search; public repos readable anonymously or with a scoped token (`GH_TOKEN`).

1. Read every `.github/workflows/*.yml`.
2. Flag `pull_request_target` and `workflow_run` triggers — both run with repo secrets in a privileged context.
3. Flag `workflow_call` (reusable workflow entry points) and `secrets: inherit` (secret pass-through to called workflows).
4. Flag `id-token: write` (OIDC token issuance → cloud impersonation) and `runs-on: self-hosted` (runner co-location with host creds).
5. Check third-party `uses:` pins: tag/branch pins instead of a 40-hex commit SHA are mutable.
6. Check composite actions in `.github/actions/` and standalone `action.yml` / `action.yaml` — reusable logic often lives outside the workflow file.

### Dev Containers / Codespaces

**When to use:** finding environment values, bootstrap commands, and host mounts exposed by dev environments.

Preconditions: files may be branch-specific; check all refs before concluding "clean".

Paths: `.devcontainer/devcontainer.json`, `.devcontainer/devcontainer.json`, `.devcontainer.json`.

1. Extract `remoteEnv` and `containerEnv` values (may hold API keys, tokens, internal hostnames).
2. Extract `initializeCommand`, `postCreateCommand`, `postAttachCommand`, `mounts` (host paths and Docker socket mounts).
3. Follow referenced Dockerfiles and scripts.
4. For Dev Container Features, inspect both `devcontainer-feature.json` and `install.sh` — a Feature's minimum layout is metadata plus an `install.sh` entrypoint.
5. Repeat per branch/tag for the same repos.

### Other control-plane files

**When to use:** non-GitHub CI or IaC frameworks.

Checklist: `.gitlab-ci.yml`, `azure-pipelines.yml`, `cloudbuild.yaml`, `Jenkinsfile`, `buildkite*`, `atlantis.yaml`, `terragrunt.hcl`, `helmfile.yaml`, `skaffold.yaml`, `argocd*`.

## Mass Local Search

**When to use:** indexed search is insufficient — need non-default branches, full history, aggressive PCRE2/multiline, or bulk automation without UI rate limits.

Preconditions: `gh` CLI authenticated (`gh auth login`), `jq`, `git`, `rg` (ripgrep with PCRE2 support), outbound network to the git host.

1. Clone shallow and shallow-safe by default; deepen only where needed.

```
gh repo list TARGET_ORG --limit 1000 --json nameWithOwner,sshUrl \
| jq -r '.[].sshUrl' \
| while read -r repo; do
dst="repos/$(basename "$repo" .git)"
git clone --depth 1 "$repo" "$dst" 2>/dev/null || true
done
```

2. Sweep for credential material (PCRE2):

```
rg -n --pcre2 \
-g '!{.git,node_modules,vendor,dist,build,coverage}' \
'(AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|AIza[0-9A-Za-z\-_]{35}|BEGIN (RSA|OPENSSH|EC) PRIVATE KEY)' \
repos/
```

3. Local search is the right tool for:
   - non-default branches and tags
   - git history
   - aggressive PCRE2 / multiline queries
   - batch triage across many repos without UI limits

## History, Branches, and Diffs

**When to use:** the interesting string existed only in a release branch, tag, or deleted commit.

Preconditions: clones exist under `repos/`; `git -C` remotes reachable for fetching refs.

1. Fetch all refs:

```
REPO_DIR=repos/some-repo
git -C "$REPO_DIR" fetch --all --tags --prune
```

2. Grep every branch and tag for high-value triggers:

```
git -C "$REPO_DIR" for-each-ref --format='%(refname:short)' refs/remotes/origin refs/tags \
| while read -r ref; do
git -C "$REPO_DIR" grep -nI -E 'pull_request_target|workflow_call|id-token: write|secrets: inherit|remoteEnv|containerEnv' "$ref" || true
done
```

3. Search all history for secret and internal-URL material:

```
git -C "$REPO_DIR" log --all -p -G 'gh[pousr]_|github_pat_|BEGIN [A-Z ]+PRIVATE KEY|internal.*https?://' -- .
```

4. No-clone alternative: on Sourcegraph use `type:diff` and `type:commit` queries for the same pivot.

## Blind Spots to Cover Explicitly

| Blind spot | Countermeasure |
|---|---|
| Default-branch-only indexing | Enumerate refs locally (`for-each-ref`), or use Sourcegraph `type:diff` / `type:commit`, or Sourcebot `rev:` with configured branches |
| Large, vendored, generated files, archives skipped or noisy | Clone and grep with excludes; check repo LFS / archives manually |
| Comments, issues, PRs, gists, wikis out of scope | Use GitLab Advanced Search; platform issue/PR APIs for the host |
| Devcontainer configs are branch-specific | Sweep all branches/tags per repo |
| Reusable workflows/actions/features outside obvious files | Search `.github/actions/`, `action.yml`, `action.yaml`, `devcontainer-feature.json`, `install.sh` |
| Per-platform syntax divergence | Re-run the same intent per engine with adjusted qualifiers |
| Secrets in history only | `git log --all -p -G` plus `git grep` over all refs |

## Platform-Specific Gotchas

- **GitHub Code Search**: default branch only. For feature branches, deleted secrets, or historical code, clone and search locally.
- **GitLab Exact Code Search**: default-branch limitation; indexes files smaller than 1 MB with fewer than 20,000 trigrams. Advanced Search covers comments, commits, wikis.
- **Sourcebot**: indexes default branch by default; additional branches/tags are configurable, and are queryable via `rev:` only when you control the index.
- **Sourcegraph**: regex, symbol, diff, and commit queries are reliable; structural search only where enabled and within documented performance limits.
- **Grep.app**: content/file/path search over a large public GitHub corpus — no org scoping.

## Secret Triage Escalation

**When to use:** candidate tokens found; you need confirmation of validity and scope.

1. Do not treat a regex hit as a confirmed leak — validate and classify by type (cloud key, PAT, OIDC, CI secret, basic auth).
2. Escalate to dedicated scanners for verification: TruffleHog or Gitleaks over the cloned corpus and history.
3. Report the exact location (repo, path, ref/branch, line) plus the minimal identifying fragment needed for triage; avoid duplicating full secret values in the report body unless the reporting channel forbids it.
4. Pair every secret hit with a check for a live dependent service (CI/CD provider, cloud STS, package registry) to scope impact.

## Output Contract

| Field | Content |
|---|---|
| Asset | Org name, repo full name, owner type (org/user) |
| Location | Repo, path, branch/tag, line number |
| Class | Secret / CI-CD weakness / IaC exposure / internal host / dangerous code path |
| Evidence | Minimal snippet or matcher fingerprint |
| Confidence | Validated / unvalidated / requires local ref sweep |
| Next action | Verify, escalate to scanner, or pivot |
