#!/usr/bin/env bash
# Build the offline knowledge baseline under /opt/knowledge.
#
# The baseline is read-only reference material for attack work:
#   - HackTricks          methodology and technique notes
#   - PayloadsAllTheThings  technique and payload references
#   - SecLists subset    curated web/password/username wordlists
#
# Upstream content is pinned by full commit SHA; blob-less fetches keep the
# layer small. The full seclists package and full-size dictionaries stay
# excluded for delivery size.
set -euo pipefail

HACKTRICKS_SHA="${HACKTRICKS_SHA:-9085b5e1c9ca764b88b6f5f233df40a0890577d8}"
PATT_SHA="${PATT_SHA:-3ac27901c711bdf3f5b65a7b1d1820a1f65bd09a}"
SECLISTS_SHA="${SECLISTS_SHA:-8f4c1846cdb02a7024bd09decce1afc1ef5df46b}"
GITHUB_MIRROR="${GITHUB_MIRROR:-}"
DEST="${DEST:-/opt/knowledge}"

test -n "$HACKTRICKS_SHA"
test -n "$PATT_SHA"
test -n "$SECLISTS_SHA"

# Route GitHub fetches through the mirror when one is configured.
git_mirror_args() {
  if [ -n "$GITHUB_MIRROR" ]; then
    printf -- '-c url.%s/.insteadOf=https://github.com/' "${GITHUB_MIRROR%/}"
  fi
}

fetch_repo() {
  local dir="$1" repo="$2" sha="$3"
  shift 3
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" remote add origin "https://github.com/${repo}.git"
  if [ "$#" -gt 0 ]; then
    # Sparse patterns must be set before the blob-less fetch so the checkout
    # only materializes the requested paths.
    git -C "$dir" sparse-checkout set --no-cone "$@"
  fi
  git -C "$dir" $(git_mirror_args) fetch -q --depth 1 --filter=blob:none origin "$sha"
  git -C "$dir" checkout -q --detach FETCH_HEAD
}

mkdir -p "$DEST/hacktricks" "$DEST/payloads-all-the-things" "$DEST/wordlists"

fetch_repo "$DEST/hacktricks" carlospolop/hacktricks "$HACKTRICKS_SHA" \
  '/src/**' '!/src/images/**' '!/src/banners/**' '!/src/files/**'

fetch_repo "$DEST/payloads-all-the-things" swisskyrepo/PayloadsAllTheThings "$PATT_SHA"

fetch_repo "$DEST/wordlists" danielmiessler/SecLists "$SECLISTS_SHA" \
  '/Discovery/Web-Content/common.txt' \
  '/Discovery/Web-Content/raft-small-directories.txt' \
  '/Discovery/Web-Content/raft-medium-directories.txt' \
  '/Passwords/Common-Credentials/10k-most-common.txt' \
  '/Passwords/Common-Credentials/100k-most-used-passwords-NCSC.txt' \
  '/Usernames/top-usernames-shortlist.txt' \
  '/Usernames/cirt-default-usernames.txt'

mkdir -p "$DEST/wordlists/web" "$DEST/wordlists/passwords" "$DEST/wordlists/usernames"
mv "$DEST/wordlists/Discovery/Web-Content/common.txt" \
   "$DEST/wordlists/Discovery/Web-Content/raft-small-directories.txt" \
   "$DEST/wordlists/Discovery/Web-Content/raft-medium-directories.txt" \
   "$DEST/wordlists/web/"
mv "$DEST/wordlists/Passwords/Common-Credentials/10k-most-common.txt" \
   "$DEST/wordlists/Passwords/Common-Credentials/100k-most-used-passwords-NCSC.txt" \
   "$DEST/wordlists/passwords/"
mv "$DEST/wordlists/Usernames/top-usernames-shortlist.txt" \
   "$DEST/wordlists/Usernames/cirt-default-usernames.txt" \
   "$DEST/wordlists/usernames/"

rm -rf "$DEST/hacktricks/.git" \
       "$DEST/payloads-all-the-things/.git" \
       "$DEST/wordlists/.git" \
       "$DEST/wordlists/Discovery" \
       "$DEST/wordlists/Passwords" \
       "$DEST/wordlists/Usernames"

test -s "$DEST/hacktricks/src/SUMMARY.md"
test -d "$DEST/hacktricks/src/pentesting-web"
test -d "$DEST/hacktricks/src/binary-exploitation"
test -s "$DEST/payloads-all-the-things/SQL Injection/README.md"
test -d "$DEST/payloads-all-the-things/Server Side Request Forgery"
test -s "$DEST/wordlists/web/common.txt"
test -s "$DEST/wordlists/web/raft-small-directories.txt"
test -s "$DEST/wordlists/web/raft-medium-directories.txt"
test -s "$DEST/wordlists/passwords/10k-most-common.txt"
test -s "$DEST/wordlists/passwords/100k-most-used-passwords-NCSC.txt"
test -s "$DEST/wordlists/usernames/top-usernames-shortlist.txt"
test -s "$DEST/wordlists/usernames/cirt-default-usernames.txt"

chmod -R a+r "$DEST"
