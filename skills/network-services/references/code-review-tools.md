# Source Code Review / SAST Field Playbook

## Threat-model before scanning

**When to use:** Any repository review where the bottleneck is analyst triage, not raw finding count.

1. Inventory entrypoints, assets, trust boundaries, API boundaries, authz paths, taint candidates, reachable components.
2. Enrich with CMDB / known-CVE / asset data so realistic attack paths rank first.
3. Split review into separate passes by lens: access control, business logic, crypto, deserialization, IaC, batch/ETL, language-specific sinks. Do not trust one generic pass.
4. Gate promotion of findings on deterministic checks: evidence completeness, majority voting, repeated independent review.
5. Run an adversarial verification pass on each promoted finding: attacker-controlled input? source-to-sink reachability? missing authorization? privilege boundary crossed? realistic impact?
6. Deduplicate related findings, map to CWE/CVSS, emit SARIF for ingestion into code-scanning platforms.

## Non-reentrant libc return buffers

**When to use:** Manual review of C/C++ that reuses pointers returned by legacy network/string helpers.

1. Grep the target for static-buffer APIs: `inet_ntoa`, `gethostbyname`, `getpwuid`, `ctime`, `asctime`, `strtok`, `localtime`.
2. Treat the returned pointer as suspicious when it is stored for later comparison, reused across branches, or used in policy decisions (SSRF prevention, host allowlists).
3. Confirm the collision: two calls returning the same storage collapse an allowlist/equality check into a tautology.

```
char *user_ip = inet_ntoa(addr_from_user);
char *allowed_ip = inet_ntoa(addr_from_policy);

if (strcmp(user_ip, allowed_ip) != 0) {
return DENY;
}
```

4. Remediation target: caller-provided-buffer APIs — `inet_ntop`, `snprintf`, explicit bounded copies.

## Validated input reused in shell-outs

**When to use:** Any code path where a parser validates input and a shell is invoked later.

1. Trace the sequence: input parsed/normalized into a struct; security decision on the parsed form; original raw string passed to a shell.
2. Identify shell-backed sinks: `system()`, `popen()`, `execl("/bin/sh", ...)`, `os.system`, `shell=True`, `child_process.exec`.

```
if (!inet_aton(ip_addr, &parsed)) {
return 1;
}

snprintf(cmd, sizeof(cmd), "ping '%s'", ip_addr);
system(cmd);
```

3. Preferred fixes: drop the shell; use `execve()` / `posix_spawn()` with a fixed argv array; derive the executed argument from the validated canonical form.

## User-controlled registry/config steering privileged control flow

**When to use:** Windows kernel driver or privileged service review where config is read at runtime.

1. Locate the config source: `WdfRequestRetrieveInputBuffer` / IOCTL input carrying a registry path, or `RtlQueryRegistryValues(..., RTL_QUERY_REGISTRY_DIRECT, ...)` writing into stack/local variables.
2. Check whether queried values select callbacks, operation modes, or other security-sensitive branches.
3. Reason about attacker control of key path, value type, size, and presence/absence semantics — a "read config, choose callback" flow becomes reliable DoS and sometimes a kernel code-execution primitive.

Red flags:

| Flag | What to look for |
|---|---|
| Path control | Absolute registry paths accepted from user mode |
| No trust anchor | No allowlist of trusted hives/keys |
| No validation | No strict type/length checks before copying into ints/structs |
| Privilege reuse | Registry-derived values stored globally and used as function pointers, dispatch selectors, or capability flags |

## Windows path handling footguns

**When to use:** Windows user-mode review, especially where a path passes validation in wide-char form but is later consumed by an ANSI API or command-line builder.

1. Audit `CreateProcess*` call sites and service definitions for unquoted path issues.
2. Trace ANSI/Wide-char mismatches that let Unicode characters transform during path canonicalization.
3. Check WorstFit / Best-Fit style reinterpretation where ANSI APIs turn Unicode into separators or traversal primitives.

## Semgrep

**When to use:** Fast, config-driven SAST with a large ruleset; also the tool of choice for testing a specific suspected source-to-sink path.

Preconditions: `semgrep` on PATH (brew or pip install). Community Edition does not trace across files — a clean run does not rule out flows through wrappers in another file.

| Tier | Languages |
|---|---|
| GA | C#, Go, Java, JavaScript, JSX, JSON, PHP, Python, Ruby, Scala, Terraform, TypeScript, TSX |
| Beta | Kotlin, Rust |
| Experimental | Bash, C, C++, Clojure, Dart, Dockerfile, Elixir, HTML, Julia, Jsonnet, Lisp |

1. Install and run the auto ruleset.

```
brew install semgrep
cd repo
semgrep scan --config auto
```

2. For an application-specific source or sink, write a local taint rule and test the path.

```
rules:
- id: flask-query-to-system
languages: [python]
severity: WARNING
message: Query parameter reaches a shell command.
mode: taint
pattern-sources:
- pattern: request.args.get(...)
exact: true
pattern-sinks:
- pattern: os.system(...)
```

3. Execute the custom rule and triage each hit for reachability and real validation.

```
semgrep scan --config flask-shell.yml /path/to/repo
```

## CodeQL

**When to use:** Deep cross-file dataflow and taint analysis with a rich standard query set; use when Semgrep's single-file limitation blocks you.

Preconditions: CodeQL CLI bundle installed and on PATH (`codeql resolve qlpacks` must succeed). Multi-language/auto-detect database creation requires `GITHUB_TOKEN`. Review current GitHub CodeQL terms before using it for private/commercial analysis.

1. Install the bundle.

```
wget https://github.com/github/codeql-action/releases/download/codeql-bundle-v2.14.3/codeql-bundle-osx64.tar.gz
mkdir ~/codeql
mv codeql-bundle* ~/codeql
cd ~/codeql
tar -xzvf codeql-bundle-*.tar.gz
rm codeql-bundle-*.tar.gz
echo 'export PATH="$PATH:~/codeql/codeql"' >> ~/.zshrc
codeql resolve qlpacks
```

2. Create the database. One language per DB, or a cluster for many.

```
codeql database create /path/repo/codeql_db --source-root /path/repo
codeql database create /path/repo/codeql_db --language javascript --source-root /path/repo
export GITHUB_TOKEN=ghp_32849y23hij4...
codeql database create /path/repo/codeql_db --db-cluster --source-root /path/repo
```

3. Analyze.

```
codeql database analyze /tmp/codeql_db/javascript --format=sarif-latest --output=/tmp/graphql_results.sarif
codeql database analyze /tmp/codeql_db javascript-security-extended --sarif-category=javascript --sarif-add-baseline-file-info --format=sarif-latest --output=/tmp/sec-extended.sarif
```

4. Scripted multi-language run.

```
export GITHUB_TOKEN=ghp_32849y23hij4...
export REPO_PATH=/path/to/repo
export OUTPUT_DIR_PATH="$REPO_PATH/codeql_results"
mkdir -p "$OUTPUT_DIR_PATH"
export FINAL_MSG="Results available in: "

echo "Creating DB"
codeql database create "$REPO_PATH/codeql_db" --db-cluster --source-root "$REPO_PATH"
for db_path in "$REPO_PATH"/codeql_db/*; do
db=$(basename "$db_path")
echo "Analyzing $db"
codeql database analyze "$db_path" --format=sarif-latest --output="${OUTPUT_DIR_PATH}/$db.sarif"
FINAL_MSG="$FINAL_MSG ${OUTPUT_DIR_PATH}/$db.sarif ,"
echo ""
done

echo $FINAL_MSG
```

5. Visualize: SARIF web viewer, or the SARIF Viewer VSCode extension. The CodeQL VSCode extension can also run queries on selected files (database still needs manual creation).

## SonarQube

**When to use:** Whole-project quality/security dashboard with issue tracking over time; needs a server instance.

Preconditions: Docker for the server; `sonar-scanner` client; server-side token for the project.

```
docker run -d --name sonarqube -e SONAR_ES_BOOTSTRAP_CHECKS_DISABLE=true -p 9000:9000 sonarqube:latest
brew install sonar-scanner
```

1. Start the container, open `http://localhost:9000`, log in (`admin:admin` / `admin:sonar`).
2. Generate a project token.
3. Scan the repo.

```
cd path/to/repo
sonar-scanner \
-Dsonar.projectKey= \
-Dsonar.sources=. \
-Dsonar.host.url=http://localhost:9000 \
-Dsonar.token=
```

## Snyk

**When to use:** Unified SCA + code + container + IaC scanning.

Preconditions: `snyk` installed and authenticated; `snyk code test` uploads source — must be enabled in Settings > Snyk Code.

```
sudo npm install -g snyk
snyk auth
```

1. Pick the target type.

| Target | Command |
|---|---|
| Code | `snyk code test` |
| Dependencies | `snyk test [--all-projects]` |
| Container | `snyk container test [image]` |
| IaC | `snyk iac test` |

2. Triage output; the VSCode extension surfaces findings inline.

## Agentic SAST pipeline (vvaharness)

**When to use:** Large repo where you want staged, evidence-gated triage candidates instead of a flat finding list.

Preconditions: Python 3, pip, network access to install the package.

```
python3 -m venv .venv
source .venv/bin/activate
pip install .
vvaharness doctor
vvaharness estimate --repo /path/to/target
vvaharness scan --repo /path/to/target --application-id 12345
```

1. Check environment, estimate cost, then scan.
2. Resume after interruption: `vvaharness scan --resume` skips completed checkpoints.
3. Collect outputs: per-target Markdown reports, `*.sarif`, `*_errors.jsonl` under `/security-scan/`.
4. Treat results as triage candidates, not confirmed vulnerabilities.

## Language-specific scanners

**When to use:** Ecosystem-default static checks to complement generic SAST.

| Ecosystem | Tool | Install | Run |
|---|---|---|---|
| Python | Bandit (AST-based) | `pip3 install bandit` | `bandit -r` |
| Python deps | Safety | `pip install safety` | `safety check` |
| Rust | cargo-audit | `cargo install cargo-audit` | `cargo audit` / `cargo audit fetch` |
| Node.js | nodejsscan | `docker run -it -p 9090:9090 opensecurity/nodejsscan:latest` | upload zip at `localhost:9090` |
| Node.js libs | RetireJS | `npm install -g retire` | `retire --colors` |
| Electron | electronegativity | — | — |
| .NET | dnSpy / `csc.exe` | — | `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe test.cs` |
| Go | gosec | — | — |
| PHP | Psalm, PHPStan | — | — |
| Solidity | solium | `npm i solium` | — |
| Java | JD-Gui, Procyon | — | `procyon -jar [jar] -o [output dir]` |

## JavaScript / Node dependency audit

**When to use:** Known-vulnerable library versions in a JS project.

```
npm install -g pnpm
cd /path/to/repo
pnpm install
pnpm audit
```

```
brew install yarn
cd /path/to/repo
yarn install
yarn npm audit
npm audit
```

## Java artifact handling

**When to use:** Inspecting or manipulating JARs during review.

```
javac -source 1.8 -target 1.8 test.java
mkdir META-INF
echo "Main-Class: test" > META-INF/MANIFEST.MF
jar cmvf META-INF/MANIFEST.MF test.jar test.class
```

| Task | Command |
|---|---|
| Execute jar | `java -jar [jar]` |
| Unzip jar | `unzip -d [output dir] [jar]` |
| Create jar | `jar -cmf META-INF/MANIFEST.MF [output jar] *` |
| Base64 SHA256 | `sha256sum [file] | cut -d' ' -f1 | xxd -r -p | base64` |
| Strip signing | `rm META-INF/.SF META-INF/.RSA META-INF/*.DSA` |
| Delete from jar | `zip -d [jar] [file]` |
| Decompile class | `procyon -o . [path to class]` |
| Compile class | `javac [path to .java]` |

## JavaScript discovery

**When to use:** Locate JS bundles and endpoints before static analysis.

1. Burp: spider the target; Sitemap → filter by extension; Sitemap → right-click domain → Engagement tools → Find scripts.
2. Archive URLs for `.js`:

```
waybackurls | grep -i "\.js" | sort -u
```

## Beautify / unminify

**When to use:** Before reading a minified bundle.

1. Prettify: prettier.io playground, beautifier.io, or OlaJS JavaScript Prettifier.
2. Structural transform of transpiled bundles: `wakaru` (decompiler/unpacker for modern frontend), `webcrack` (obfuscator.io, unminify, unpack).
3. LLM-assisted renaming of minified identifiers: `humanify` (model proposes names, Babel does structural transforms).
4. Decode/decompress captured bundle payloads with CyberChef.

## Deobfuscate / unpack

**When to use:** Bundle is packed or obfuscated and you need readable source.

1. Hunt for source maps: `foo.js.map` for `foo.js`; use JS Miner to locate them; run an active scan in the same session.
2. With maps found, use Maximize to deobfuscate.
3. Without maps, try JSnice (`http://jsnice.org/`, npm `jsnice`): open options, unselect "Infer types", and remove blank lines before the script to avoid parsing errors.
4. Console trick: replace the trailing expression with `console.log(...)`, then run the modified script in `https://jsconsole.com/` to print instead of execute; feed the output to the prettier playground.
5. If the output is still packed, the bundle is recursively packed — repeat.
6. Do not assume full deobfuscation is achievable.

## WordPress plugin review

**When to use:** Auditing a WordPress install's plugins for known flaws.

1. Run the plugin security checker: `https://www.pluginvulnerabilities.com/plugin-security-checker/`.
2. Cross-check plugin versions against known vulnerabilities.
