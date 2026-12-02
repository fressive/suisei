#!/bin/sh
# Install curated credential wordlists (passwords / usernames / device default
# creds) derived from SecLists and compact CTF micro-wordlists from muteki
# into /usr/share/wordlists.
#
# Every file is pinned twice - by the upstream commit (SECLISTS_COMMIT /
# MUTEKI_COMMIT) and by its own sha256 - so an upstream rewrite fails the
# build loudly instead of silently shipping different content.
#
# Merge semantics (verified against the pinned commit):
#   * default-creds/all.txt       `user:pass`, split on the FIRST colon, so a
#                                 password may itself contain a colon
#   * default-creds/users.txt     first field of all.txt
#   * default-creds/passwords.txt everything after the first colon
#
# Usage:
#   SECLISTS_COMMIT=<sha> install-wordlists.sh                  # install
#   SECLISTS_COMMIT=<sha> install-wordlists.sh --refresh        # refresh SecLists manifest
#   MUTEKI_COMMIT=<sha>   install-wordlists.sh --refresh-muteki # refresh ctf-micro manifest
#
# Environment:
#   SECLISTS_COMMIT    SecLists commit to fetch from (required)
#   MUTEKI_COMMIT      FishCodeTech/muteki commit for ctf-micro (pinned default)
#   WITH_FULL_ROCKYOU  "1" to also install the full rockyou dump (default 0)
#   DEST               install root (default /usr/share/wordlists)

set -eu

SECLISTS_COMMIT="${SECLISTS_COMMIT:?SECLISTS_COMMIT must be set}"
SECLISTS_RAW="https://raw.githubusercontent.com/danielmiessler/SecLists/${SECLISTS_COMMIT}"
MUTEKI_COMMIT="${MUTEKI_COMMIT:-42aef6ea7f3af714a822710b4f350e9cf55dcd2f}"
MUTEKI_RAW="https://raw.githubusercontent.com/FishCodeTech/muteki/${MUTEKI_COMMIT}"
DEST="${DEST:-/usr/share/wordlists}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# group | install name | SecLists path | sha256
MANIFEST='
passwords common-100.txt Passwords/Common-Credentials/2025-199_most_used_passwords.txt 5bc5e9cb580bbc5c02999b8f96694f692fbc24c140f814c917069aabee174529
passwords common-1k.txt Passwords/Honeypot-Captures/SSH-passwords_1000_14d_2026-08_LureScope.txt 9d48d1a35481cf81bda10555805b932244d45da80e96463e778c14544dbfa0be
passwords common-10k.txt Passwords/Common-Credentials/Pwdb_top-10000.txt d9a018818f2357ac34c0534bdfd67826811859ae858bfd6398559085c7f4e925
passwords common-100k.txt Passwords/Common-Credentials/Pwdb_top-100000.txt 07f876a616f08fb2cc5c3e0ce04e4a6d1123380580472b0997baebc4e8226977
passwords pwdb-top1k.txt Passwords/Common-Credentials/Pwdb_top-1000.txt 9a648a4f30a399af3fed0ff097d7c4f98a73e2e043ba9748d84a1c49f23c0725
passwords ncsc-100k.txt Passwords/Common-Credentials/100k-most-used-passwords-NCSC.txt c2e5696882c603b76bb67a47ee970897e5a76fc4c3f5547abe3d0ca340c576e0
passwords honeypot-multi.txt Passwords/Honeypot-Captures/multiplesources-passwords-fabian-fingerle.de.txt b27b47cd3fe7a692d2d2c5eb789da9737f12ddb510aa832c5fe88cfebd8cd71b
passwords darkweb-top10k.txt Passwords/Common-Credentials/darkweb2017_top-10000.txt 479f095b0dfbae07546245441f64a45b7137352617b4caf25b81ea551e67c9af
passwords probable-top12k.txt Passwords/Common-Credentials/probable-v2_top-12000.txt ea4c906ebb0b26790c549a047962573f72ccc26f42212b83d70165d9c03fb72b
passwords chinese-top1k.txt Passwords/Common-Credentials/Language-Specific/Chinese-common-password-list-top-1000.txt b7faa79a2d2b1e28d01c5e62e9e61556b5c46802d283195dd60f3e8abf008617
passwords chinese-top10k.txt Passwords/Common-Credentials/Language-Specific/Chinese-common-password-list-top-10000.txt 35b1c1052d2af6c6aa069d5bc70e55cf51434141fdf3dc12d6a288792b60e21a
passwords chinese-top100k.txt Passwords/Common-Credentials/Language-Specific/Chinese-common-password-list-top-100000.txt 5acd0862c3b6efccc12f7f94f96ba5e45ab4d455d7e63b55c59a2510dfea2fae
passwords corporate.txt Passwords/corporate_passwords.txt 776ae0e830751c7f0f6410e8f54be71f8c39f34bf725d18948667c67d0172343
passwords ssh-top20.txt Passwords/Common-Credentials/top-20-common-SSH-passwords.txt d849910410be0adf8720ef635ba796e28fc72c7c0d4a399a8114b29a454eaa95
passwords worst-500.txt Passwords/Common-Credentials/500-worst-passwords.txt 91ae15ff637c9187aa102dc180952840523a5eed024392c5d038e0305e658608
passwords default-passwords.txt Passwords/Default-Credentials/default-passwords.txt 6ebb74eaa70eea703c689e29810390008f47501591dc9d62f52ce0a96a287359
passwords cirt-net.txt Passwords/Default-Credentials/cirt-net_collection.txt c1509da3325f0bb19bcfaa8d792b028238a5bd09046a1787d33fc447f77596ca
passwords vnc-defaults.txt Passwords/Default-Credentials/vnc-betterdefaultpasslist.txt 2bb06280ad7440c974541c3451f1cb64733d5597d1c12d5f1f374f5c00fc718b
passwords rockyou-50.txt Passwords/Leaked-Databases/rockyou-50.txt d1423cd253e5f0a117b3127822ab47df3760e057d083c506e4ad51b83673e2b4
passwords rockyou-75.txt Passwords/Leaked-Databases/rockyou-75.txt d36811f6d5c8dd78c52738efa730689422ac2a9a0ea28255928ae16fbbbcb83d
usernames honeypot-ssh-1000.txt Usernames/Honeypot-Captures/SSH-usernames_1000_14d_2026-08_LureScope.txt 7b497ce6ab5b6973bd0301db30242490a432bf0890a8599925cfa2ed8a2025eb
usernames names.txt Usernames/Names/names.txt b8532dd064a6ea410cbcc00afae347dccd9d6df83ad834a5500b5a2881229bdb
usernames firstnames-usa-1000.txt Usernames/Names/malenames-usa-top1000.txt 229d8cf63e70bdd7419a5e51ab078997fc1487c1e63e16f88465f06070e609bc
usernames lastnames-usa-1000.txt Usernames/Names/familynames-usa-top1000.txt 2229934682aa837216c3bb46173e49f867b7298f89142ea106794f7e37a9343e
pairs ssh-betterdefaultpasslist.txt Passwords/Default-Credentials/ssh-betterdefaultpasslist.txt 774952c118d8939037329d3dda78dbac793de4007a25dc3719918dc1a4936d91
pairs telnet-betterdefaultpasslist.txt Passwords/Default-Credentials/telnet-betterdefaultpasslist.txt 9b3c45c3aa96012843e2b58646002ab69011b9130b706f284440fdb5c8e833ad
pairs telnet-phenoelit.txt Passwords/Default-Credentials/telnet-phenoelit.txt 9b747e637e5693c4732c9e13715cbf75c27d19fd3d9af136d55edfbbb5b9ef19
pairs mysql-betterdefaultpasslist.txt Passwords/Default-Credentials/mysql-betterdefaultpasslist.txt 3e070cc51402498d34d4cd6bdf20beb0663c06793fb9b9fb5eb779bf4139c301
pairs postgres-betterdefaultpasslist.txt Passwords/Default-Credentials/postgres-betterdefaultpasslist.txt 68d9f23d3dccec63466c03cebc1ff6d71966afca9d84977e0b04793b542ee5d8
pairs tomcat-betterdefaultpasslist.txt Passwords/Default-Credentials/tomcat-betterdefaultpasslist.txt ed531059c4ccc15f4cbf3c76fc4eb58953d5dece6d1bd6fab231b86694113381
pairs oracle-betterdefaultpasslist.txt Passwords/Default-Credentials/oracle-betterdefaultpasslist.txt bf5d0f431975b258192b28dac087b7b1822aee26aac69aa192101b0614d0272e
pairs mssql-betterdefaultpasslist.txt Passwords/Default-Credentials/mssql-betterdefaultpasslist.txt 91891c00d643e3fdc8829d53308f0bc230760d01c23a7f98fac7fdb4a832a9cc
pairs db2-betterdefaultpasslist.txt Passwords/Default-Credentials/db2-betterdefaultpasslist.txt 34b3a8cbdf13d92b4d8e9c287631fb4afb9e3d07056844e4aca1703b0e798333
pairs windows-betterdefaultpasslist.txt Passwords/Default-Credentials/windows-betterdefaultpasslist.txt 066d8234a16966750ebb8d96c287c54321d8fd28afb6054dd1d19edf9f595df2
pairs ftp-betterdefaultpasslist.txt Passwords/Default-Credentials/ftp-betterdefaultpasslist.txt 5c3e05dd160fcfac0dec84ce187f35e78fba0cf501525649da608b94bac08ab2
pairs avaya_defaultpasslist.txt Passwords/Default-Credentials/avaya_defaultpasslist.txt 5ea604c7a296146eb14750d09128bb3c581445cb0efac89ac103d37513390de2
'

# group | install name | muteki path | sha256
CTF_MICRO_MANIFEST='
ctf-micro flag_hunting.txt docker/worker/wordlists/ctf-micro/flag_hunting.txt 63bcc7f081675a744eb42e7495f7b898fbab688e610a830eca60426209c1faab
ctf-micro lfi.txt docker/worker/wordlists/ctf-micro/lfi.txt 22f9b6e5135c715d8efeae8f8ff6a6286dd023f6ce1dc7b896a03b16dfa788e7
ctf-micro passwords.txt docker/worker/wordlists/ctf-micro/passwords.txt 193d4a3c3e821ae538eebbdcae241183eebc7e7bd9290127b27591f8c5d4aa2c
ctf-micro paths.txt docker/worker/wordlists/ctf-micro/paths.txt 6495f518f3fb9c3aa7deeeca46fe770fb9d5ffb3e54e249c7eab0e68531c66de
ctf-micro sqli.txt docker/worker/wordlists/ctf-micro/sqli.txt 1cadbb18a33d498194f6fc4893ea489bac0c25032ac121a38038de3a96c60500
ctf-micro usernames.txt docker/worker/wordlists/ctf-micro/usernames.txt c555f619874eebdcd523c9a750881e6160ddf30057dd00db0aa8f251dfc7d81e
'

ROCKYOU_SHA256=47c070a029bcdb4cbd0e02c69fed136ef46dce4048ddbadf177daa5e885b8172

# Optional local mirror of the SecLists (and optional ctf-micro) tree.
#
# Some build hosts cannot reach raw.githubusercontent.com (e.g. an IPv6-only DNS
# answer on a host without IPv6 egress, or 443 blocked to the GitHub CDN).
# When WORDLIST_MIRROR points at a directory laid out like SecLists — i.e.
# `<mirror>/Passwords/Common-Credentials/...` — the files are read from there
# instead of being fetched. For ctf-micro, `<mirror>/docker/worker/wordlists/ctf-micro/...`
# or `<mirror>/ctf-micro/...` are both checked before falling back upstream.
# The sha256 gate is unchanged, so a mirror serving different content still fails the build.
WORDLIST_MIRROR="${WORDLIST_MIRROR:-}"
GITHUB_MIRROR="${GITHUB_MIRROR:-}"
GH_PREFIX=""
if [ -n "$GITHUB_MIRROR" ]; then
  GH_PREFIX="${GITHUB_MIRROR%/}/"
fi

# Fetch one wordlist file and install it only if its digest matches.
# $1 = source-relative path, $2 = expected sha256, $3 = destination file
# $4 = upstream raw base URL (default SECLISTS_RAW), $5 = optional mirror-alt path
#
# `-4` forces IPv4: a build host whose DNS prefers the AAAA record but has no
# IPv6 egress otherwise hangs on every download.
fetch() {
  src="$1"; want="$2"; dst="$3"
  base_url="${4:-$SECLISTS_RAW}"
  mirror_alt="${5:-}"
  dl_ok=0
  if [ -n "$WORDLIST_MIRROR" ]; then
    case "$WORDLIST_MIRROR" in
      http://*|https://*)
        if wget -4 -q --tries=5 --timeout=20 "$WORDLIST_MIRROR/$src" -O "$WORK/dl"; then
          dl_ok=1
        elif [ -n "$mirror_alt" ] && wget -4 -q --tries=5 --timeout=20 "$WORDLIST_MIRROR/$mirror_alt" -O "$WORK/dl"; then
          dl_ok=1
        fi ;;
      *)
        if [ -f "$WORDLIST_MIRROR/$src" ]; then
          cp "$WORDLIST_MIRROR/$src" "$WORK/dl"
          dl_ok=1
        elif [ -n "$mirror_alt" ] && [ -f "$WORDLIST_MIRROR/$mirror_alt" ]; then
          cp "$WORDLIST_MIRROR/$mirror_alt" "$WORK/dl"
          dl_ok=1
        fi ;;
    esac
  fi
  if [ "$dl_ok" -eq 0 ]; then
    if [ -n "$GH_PREFIX" ] && wget -4 -q --tries=3 --timeout=20 "${GH_PREFIX}${base_url}/${src}" -O "$WORK/dl"; then
      dl_ok=1
    else
      wget -4 -q --tries=5 --timeout=20 "$base_url/$src" -O "$WORK/dl"
    fi
  fi
  got="$(sha256sum "$WORK/dl" | cut -d' ' -f1)"
  if [ "$got" != "$want" ]; then
    echo "sha256 mismatch for $src: expected $want, got $got" >&2
    exit 1
  fi
  install -D -m 0644 "$WORK/dl" "$dst"
}

if [ "${1:-}" = "--refresh" ]; then
  # Print a fresh manifest for a newer SECLISTS_COMMIT; paste it back above.
  printf '%s\n' "$MANIFEST" > "$WORK/manifest"
  while read -r group name path sha; do
    case "$group" in ''|'#'*) continue ;; esac
    wget -4 -q --tries=5 "$SECLISTS_RAW/$path" -O "$WORK/dl"
    printf '%s %s %s %s\n' "$group" "$name" "$path" "$(sha256sum "$WORK/dl" | cut -d' ' -f1)"
  done < "$WORK/manifest"
  exit 0
fi

if [ "${1:-}" = "--refresh-muteki" ]; then
  # Print a fresh manifest for a newer MUTEKI_COMMIT; paste it back above.
  printf '%s\n' "$CTF_MICRO_MANIFEST" > "$WORK/ctf_micro_manifest"
  while read -r group name path sha; do
    case "$group" in ''|'#'*) continue ;; esac
    wget -4 -q --tries=5 "$MUTEKI_RAW/$path" -O "$WORK/dl"
    printf '%s %s %s %s\n' "$group" "$name" "$path" "$(sha256sum "$WORK/dl" | cut -d' ' -f1)"
  done < "$WORK/ctf_micro_manifest"
  exit 0
fi

mkdir -p "$DEST/passwords" "$DEST/usernames" "$DEST/default-creds/sources" "$DEST/ctf-micro" "$WORK/pairs"

# Read the manifest from a file rather than a pipe: a `while read` fed by a
# pipe runs in a subshell, so `exit 1` inside it would not fail the build.
printf '%s\n' "$MANIFEST" > "$WORK/manifest"
while read -r group name path sha; do
  case "$group" in ''|'#'*) continue ;; esac
  case "$group" in
    passwords) fetch "$path" "$sha" "$DEST/passwords/$name" ;;
    usernames) fetch "$path" "$sha" "$DEST/usernames/$name" ;;
    pairs)     fetch "$path" "$sha" "$WORK/pairs/$name" ;;
    *) echo "unknown manifest group: $group" >&2; exit 1 ;;
  esac
done < "$WORK/manifest"

printf '%s\n' "$CTF_MICRO_MANIFEST" > "$WORK/ctf_micro_manifest"
while read -r group name path sha; do
  case "$group" in ''|'#'*) continue ;; esac
  case "$group" in
    ctf-micro) fetch "$path" "$sha" "$DEST/ctf-micro/$name" "$MUTEKI_RAW" "ctf-micro/$name" ;;
    *) echo "unknown ctf-micro manifest group: $group" >&2; exit 1 ;;
  esac
done < "$WORK/ctf_micro_manifest"

# Merge the `user:pass` sources. Split on the FIRST colon so a password may
# contain colons; drop rows without a user or without a password.
cat "$WORK"/pairs/*.txt \
  | grep -E '^[^:]+:.+$' \
  | LC_ALL=C sort -u > "$DEST/default-creds/all.txt"
cut -d: -f1  "$DEST/default-creds/all.txt" | LC_ALL=C sort -u > "$DEST/default-creds/users.txt"
cut -d: -f2- "$DEST/default-creds/all.txt" | LC_ALL=C sort -u | grep -v '^$' > "$DEST/default-creds/passwords.txt"
install -m 0644 "$WORK"/pairs/*.txt "$DEST/default-creds/sources/"

# Integrity gate: the merge semantics above are pinned by these counts.
check_count() {
  got="$(wc -l < "$1")"
  if [ "$got" -ne "$2" ]; then
    echo "unexpected line count in $1: got $got, expected $2" >&2
    exit 1
  fi
}
check_count "$DEST/default-creds/all.txt" 1511
check_count "$DEST/default-creds/users.txt" 868
check_count "$DEST/default-creds/passwords.txt" 1155

# Optional: the full rockyou dump. hashcat and hydra both read .gz wordlists
# natively, so it ships gzip-only.
if [ "${WITH_FULL_ROCKYOU:-0}" = "1" ]; then
  rockyou_rel="Passwords/Leaked-Databases/rockyou.txt.tar.gz"
  if [ -n "$WORDLIST_MIRROR" ] && [ -f "$WORDLIST_MIRROR/$rockyou_rel" ]; then
    cp "$WORDLIST_MIRROR/$rockyou_rel" "$WORK/rockyou.tar.gz"
  else
    wget -4 -q --tries=5 "$SECLISTS_RAW/$rockyou_rel" -O "$WORK/rockyou.tar.gz"
  fi
  echo "$ROCKYOU_SHA256  $WORK/rockyou.tar.gz" | sha256sum -c -
  tar -xzOf "$WORK/rockyou.tar.gz" rockyou.txt | gzip -9 > "$DEST/passwords/rockyou.txt.gz"
fi
