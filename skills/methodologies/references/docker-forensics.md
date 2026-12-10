# Docker Forensics

Operational playbook for investigating suspected container compromise. All commands assume a Linux host with an active Docker daemon and shell access to it.

## Container filesystem diffing

**When to use:** First step whenever a running container is suspected of compromise — identifies added/changed/deleted paths relative to the image.

**Preconditions:** Docker daemon access (`docker ps` succeeds as the current user, or via `sudo`). Container must still exist.

1. Enumerate running containers and note the target name/ID:

```
docker ps
```

2. Diff the container's writable layer against its image:

```
docker diff wordpress
```

3. Interpret the status prefix per line: `C` = Changed, `A` = Added, `D` = Deleted. Lines are paths relative to the container root.

4. Prioritise paths worth pulling: `/etc/shadow`, `/etc/passwd`, `/etc/cron*`, `/root/.ssh`, `/usr/bin`, `/usr/sbin`, web roots and application config files, plus anything under `/tmp`, `/var/tmp`, `/dev/shm`.

## Extracting suspect files from a running container

**When to use:** A path flagged by `docker diff` must be inspected without modifying the container.

1. Copy the file out to the current directory (source path is container-side):

```
docker cp wordpress:/etc/shadow shadow
```

2. For text config/credential files, review directly, e.g.:

```
cat shadow
```

3. For binaries, record a hash and compare against a trusted copy:

```
sha256sum shadow
file shadow
```

## Baseline comparison against a clean container

**When to use:** You need to know whether a modified file differs from the shipped original.

**Preconditions:** The original image/tag is still available locally or pullable. Use a throwaway container; do not attach it to production services.

1. Start a disposable container from the same image:

```
docker run -d lamp-wordpress
```

2. Extract the pristine file using the new container's ID (from step 1 output or `docker ps -l`):

```
docker cp b5d53e8b468e:/etc/shadow original_shadow
```

3. Diff pristine vs. suspect copy:

```
diff original_shadow shadow
```

4. Clean up the disposable container:

```
docker rm -f b5d53e8b468e
```

## Interactive shell into a container

**When to use:** You need to inspect a newly added file in context (scripts, configs, running processes) that `docker cp` alone will not explain.

**Preconditions:** An interactive shell binary must exist in the image (`bash`, else fall back to `sh`).

1. Exec an interactive shell:

```
docker exec -it wordpress bash
```

2. Useful in-container checks:

```
ls -la /tmp /var/tmp /dev/shm
ps aux
netstat -antp
cat /etc/crontab; ls -la /etc/cron.*
```

3. Exit with `exit`. Prefer read-only commands — the container's writable layer is evidence.

## Exported image analysis with container-diff

**When to use:** You were handed an exported image tarball (`.tar`) instead of a live container and need a structured summary of layer changes.

**Preconditions:** `container-diff` installed and on `PATH`; the tarball is a valid `docker save` archive.

1. Export an image you own to a tar archive:

```
docker save > image.tar
```

2. Run the size-layer analyzer (shows files added in each layer, and the size delta):

```
container-diff analyze -t sizelayer image.tar
```

3. Run the history analyzer (shows `RUN`/build commands per layer):

```
container-diff analyze -t history image.tar
```

4. Run the metadata analyzer (layer digests, creation times, entrypoint/cmd/env):

```
container-diff analyze -t metadata image.tar
```

5. Cross-reference the file paths surfaced by `sizelayer` against the layer history to find the build step that introduced them.

## Image metadata and build history

**When to use:** You need image configuration (entrypoint, env, exposed ports, labels) and the sequence of build commands without running the image.

**Preconditions:** Image present in the local daemon.

1. Inspect the image:

```
docker inspect
```

2. Show full, untruncated build history:

```
docker history --no-trunc
```

3. Read `Cmd`, `Entrypoint`, `Env`, `Labels`, and `Config.User` from the inspect output — a changed entrypoint or added `ENV` is a common persistence indicator.

## Dockerfile reconstruction

**When to use:** You need a readable Dockerfile equivalent of an image to understand how it was built and what the runtime user/entrypoint are.

**Preconditions:** Outbound access to pull `alpine/dfimage`; ability to mount `/var/run/docker.sock` into the helper container.

1. Define the alias:

```
alias dfimage="docker run -v /var/run/docker.sock:/var/run/docker.sock --rm alpine/dfimage"
```

2. Generate the Dockerfile for the target image:

```
dfimage -sV=1.36 madhuakula/k8s-goat-hidden-in-layers
```

3. Review the emitted instructions for late-stage `RUN` steps, `ADD`/`COPY` of unexpected files, and `USER` changes.

## Dive layer inspection

**When to use:** You want an interactive view of which files each image layer added, modified, or removed — especially for images with hidden layers.

**Preconditions:** `dive` installed (v0.10.0 or later); image archive available; Docker daemon usable for `docker load`.

1. Load the archive into the local Docker repo:

```
sudo docker load
```

2. Launch dive against the image tag:

```
dive <image:tag>
```

3. Navigate: `Tab` switches views (Files / Added-by / Commands), `Space` collapses/expands folders, `Ctrl-C` exits.

4. Note: dive shows only the final layer set for the loaded tag — intermediate stage contents are not directly browsable. For those, decompress the layers manually.

## Manual layer decompression

**When to use:** You need the raw contents of each layer (including intermediate build stages) to inspect files dive cannot show.

**Preconditions:** An exported image tar archive; `tar` available; a working directory with enough space.

1. Extract the archive:

```
tar -xf image.tar
```

2. Extract each layer's filesystem into its own directory:

```
for d in `find * -maxdepth 0 -type d`; do cd $d; tar -xf ./layer.tar; cd ..; done
```

3. Compare consecutive layer directories to isolate added/modified paths, then grep for interesting artefacts:

```
grep -rIl -e 'authorized_keys' -e 'BEGIN RSA PRIVATE KEY' -e 'curl -s' -e 'base64 -d' */ 
```

4. Review per-layer `json`/`manifest.json` for build commands and timestamps.

## Memory-resident credentials

**When to use:** Secrets are only present in process memory (DB passwords, API tokens, private keys) and not in the on-disk files you already collected.

**Preconditions:** On Linux, the host's ancestor PID namespace can see processes inside a container's child PID namespace — run from the host, not from inside the container. Dumping memory requires host credentials plus permissive capabilities and an LSM/ptrace policy that allows it (e.g. `CAP_SYS_PTRACE`, `kernel.yama.ptrace_scope` not blocking the target, AppArmor/SELinux permitting the read). Verify before attempting.

1. Locate the container's processes from the host PID namespace:

```
ps -ef
```

2. Identify the process PID of interest and confirm the namespace relationship:

```
ls -l /proc/<pid>/ns/pid
readlink /proc/<pid>/exe
```

3. Dump the process memory from the host:

```
sudo gcore <pid>
```

4. Extract printable strings and search for credential material:

```
strings /proc/<pid>/mem > memdump.txt
grep -iE -e 'password' -e 'passwd' -e 'secret' -e 'token' -e 'api[_-]?key' -e 'BEGIN [A-Z ]*PRIVATE KEY' memdump.txt
```

5. Alternate, non-invasive read of the process environment (often holds credentials without a core dump):

```
sudo cat /proc/<pid>/environ | tr '\0' '\n'
```

6. Record and preserve the dump as evidence; delete the core file only after analysis.

## Evidence handling

**When to use:** Any step above that mutates or creates artifacts.

1. Copy suspect files out before running any command inside the container; `docker exec` writes to the container's writable layer.
2. Keep the exported `image.tar` and layer directories read-only; hash them:

```
sha256sum image.tar
```

3. Log every container/image ID, tag, digest, and timestamp you touch.
4. Do not `docker rm` a suspect container until its writable layer has been exported:

```
docker export wordpress > container_fs.tar
```

5. Do not restart or stop the container — a restart destroys the in-memory credential state required by the memory step.
