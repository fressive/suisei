# syntax=docker/dockerfile:1

FROM ghcr.io/voidzero-dev/vite-plus:0.2.9 AS build
USER root
RUN install -d -o vp -g vp /app
USER vp
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY --chown=vp:vp packages/core/package.json packages/core/package.json
COPY --chown=vp:vp packages/cli/package.json packages/cli/package.json
COPY --chown=vp:vp packages/web/package.json packages/web/package.json
RUN vp install --frozen-lockfile

COPY --chown=vp:vp tsconfig.base.json vite.config.ts ./
COPY --chown=vp:vp packages ./packages
RUN vp -C packages/web build \
    && test -f /app/packages/web/dist/index.html \
    && node -e 'import("node:fs").then((fs) => fs.copyFileSync(process.execPath, "/tmp/node"))' \
    && chmod 0755 /tmp/node \
    && strip --strip-unneeded /tmp/node

FROM ghcr.io/voidzero-dev/vite-plus:0.2.9 AS deps
USER root
RUN install -d -o vp -g vp /app
USER vp
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY --chown=vp:vp packages/core/package.json packages/core/package.json
COPY --chown=vp:vp packages/cli/package.json packages/cli/package.json
COPY --chown=vp:vp packages/web/package.json packages/web/package.json
RUN vp install --frozen-lockfile --prod --filter @suisei/cli... \
    && mkdir -p /app/packages/core/node_modules /app/packages/cli/node_modules \
    && find /app/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -iname 'README' -o -iname 'README.md' -o -iname 'README.txt' -o -iname 'CHANGELOG' -o -iname 'CHANGELOG.md' -o -iname 'CHANGELOG.txt' -o -iname 'HISTORY' -o -iname 'HISTORY.md' -o -iname 'HISTORY.txt' \) -delete

FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    NODE_ENV=production \
    SUISEI_HOME=/data \
    SUISEI_HOST=0.0.0.0 \
    SUISEI_PORT=4317 \
    SUISEI_WEB_ROOT=/app/packages/web/dist \
    SQLITE_TMPDIR=/var/tmp \
    ONELISTFORALL=/usr/share/wordlists/onelistforall.txt \
    PASSWORD_WORDLISTS=/usr/share/wordlists/passwords \
    USERNAME_WORDLISTS=/usr/share/wordlists/usernames \
    DEFAULT_CREDS_LIST=/usr/share/wordlists/default-creds/all.txt \
    PATH="/opt/ctf-venv/bin:${PATH}"

# System, network, database, OCR/stego, archive, and binary-triage toolchains
RUN printf 'path-exclude=/usr/share/doc/*\npath-exclude=/usr/share/man/*\npath-exclude=/usr/share/groff/*\npath-exclude=/usr/share/info/*\npath-exclude=/usr/share/lintian/*\npath-exclude=/usr/share/locale/*\npath-include=/usr/share/locale/en*\npath-include=/usr/share/locale/zh*\n' > /etc/dpkg/dpkg.cfg.d/01-nodoc \
    && apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      bc \
      binutils \
      binwalk \
      bubblewrap \
      ca-certificates \
      cabextract \
      checksec \
      cpio \
      curl \
      default-mysql-client \
      dnsutils \
      elfutils \
      ent \
      file \
      foremost \
      ftp \
      g++ \
      gcc \
      gdb \
      gdbserver \
      gifsicle \
      git \
      hydra \
      imagemagick \
      iproute2 \
      iputils-ping \
      john \
      jq \
      ldap-utils \
      libarchive-tools \
      libatomic1 \
      libffi-dev \
      libgmp-dev \
      libimage-exiftool-perl \
      libmpc-dev \
      libmpfr-dev \
      libssl-dev \
      libstdc++6 \
      ltrace \
      lz4 \
      make \
      nasm \
      netcat-openbsd \
      nmap \
      openssh-client \
      openssl \
      optipng \
      outguess \
      p7zip-full \
      patchelf \
      pngcheck \
      pngcrush \
      postgresql-client \
      procps \
      python3 \
      python3-dev \
      python3-pip \
      python3-requests \
      python3-venv \
      qrencode \
      redis-tools \
      ripgrep \
      smbclient \
      socat \
      sqlite3 \
      squashfs-tools \
      sshpass \
      steghide \
      stegsnow \
      strace \
      tcpdump \
      tesseract-ocr \
      tesseract-ocr-eng \
      unzip \
      webp \
      wget \
      whois \
      xxd \
      xz-utils \
      yara \
      zbar-tools \
      zip \
      zstd \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* \
    && for bin in /usr/sbin/john /usr/sbin/*2john /usr/sbin/unshadow /usr/sbin/unafs; do [ -e "$bin" ] && ln -sf "$bin" /usr/local/bin/; done || true

# Standalone Web fuzzer (ffuf) and UPX unpacker
ARG FFUF_VERSION=2.1.0
ARG FFUF_LINUX_AMD64_SHA256=fc2c82736c14dcbea4daf3d3cf3878c1c4773008ba45c2bc0fceba7d17b40bb5
ARG UPX_VERSION=5.2.0
ARG UPX_LINUX_AMD64_SHA256=3db5d3294707439db97866feab8d75d800f028f48481a40547411824da4288a1
RUN arch="$(dpkg --print-architecture)" \
    && case "$arch" in \
      amd64) \
        wget -q --tries=5 "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_amd64.tar.gz" -O /tmp/ffuf.tar.gz \
        && echo "${FFUF_LINUX_AMD64_SHA256}  /tmp/ffuf.tar.gz" | sha256sum -c - \
        && tar -xzf /tmp/ffuf.tar.gz -C /tmp ffuf \
        && install -m 0755 /tmp/ffuf /usr/local/bin/ffuf \
        && wget -q --tries=5 "https://github.com/upx/upx/releases/download/v${UPX_VERSION}/upx-${UPX_VERSION}-amd64_linux.tar.xz" -O /tmp/upx.tar.xz \
        && echo "${UPX_LINUX_AMD64_SHA256}  /tmp/upx.tar.xz" | sha256sum -c - \
        && tar -xJf /tmp/upx.tar.xz -C /tmp \
        && install -m 0755 "/tmp/upx-${UPX_VERSION}-amd64_linux/upx" /usr/local/bin/upx ;; \
      arm64) \
        wget -q --tries=5 "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_arm64.tar.gz" -O /tmp/ffuf.tar.gz \
        && tar -xzf /tmp/ffuf.tar.gz -C /tmp ffuf \
        && install -m 0755 /tmp/ffuf /usr/local/bin/ffuf \
        && wget -q --tries=5 "https://github.com/upx/upx/releases/download/v${UPX_VERSION}/upx-${UPX_VERSION}-arm64_linux.tar.xz" -O /tmp/upx.tar.xz \
        && tar -xJf /tmp/upx.tar.xz -C /tmp \
        && install -m 0755 "/tmp/upx-${UPX_VERSION}-arm64_linux/upx" /usr/local/bin/upx ;; \
      *) echo "Unsupported arch: $arch" >&2 && exit 1 ;; \
    esac \
    && rm -rf /tmp/ffuf /tmp/ffuf.tar.gz "/tmp/upx-${UPX_VERSION}-"* /tmp/upx.tar.xz

# Curated compact Web enumeration wordlists (OneListForAll micro & short)
#
# `-4` forces IPv4: a build host whose DNS prefers the AAAA record but has no
# IPv6 egress otherwise hangs on every download.
ARG ONELISTFORALL_COMMIT=32292ee62433c246826946824471d9b878b016c8
ARG ONELISTFORALL_MICRO_SHA256=a1f0cc2e9ee61dc2d7ae2679cbe1a10915d92d8fd848a1102907506954693b7a
ARG ONELISTFORALL_SHORT_SHA256=cabd3c58dc3de24ba3d18ac6ea5ff20e0bcdf352a915609f4f55bf46c9b0ebb1
RUN mkdir -p /usr/share/wordlists \
    && wget -4 -q --tries=5 --timeout=20 --waitretry=2 \
      "https://raw.githubusercontent.com/six2dez/OneListForAll/${ONELISTFORALL_COMMIT}/onelistforallmicro.txt" \
      -O /usr/share/wordlists/onelistforallmicro.txt \
    && wget -4 -q --tries=5 --timeout=20 --waitretry=2 \
      "https://raw.githubusercontent.com/six2dez/OneListForAll/${ONELISTFORALL_COMMIT}/onelistforallshort.txt" \
      -O /usr/share/wordlists/onelistforallshort.txt \
    && echo "${ONELISTFORALL_MICRO_SHA256}  /usr/share/wordlists/onelistforallmicro.txt" | sha256sum -c - \
    && echo "${ONELISTFORALL_SHORT_SHA256}  /usr/share/wordlists/onelistforallshort.txt" | sha256sum -c - \
    && ln -s onelistforallshort.txt /usr/share/wordlists/onelistforall.txt

# Dedicated Python penetration/CTF venv (avoids Debian PEP 668 externally-managed conflicts)
# Optional PyPI index override for slow direct-PyPI build hosts (e.g. China mirrors).
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN python3 -m venv /opt/ctf-venv \
    && PIP_INDEX_URL="${PIP_INDEX_URL}" /opt/ctf-venv/bin/python -m pip install --no-cache-dir --upgrade pip setuptools wheel \
    && PIP_INDEX_URL="${PIP_INDEX_URL}" /opt/ctf-venv/bin/python -m pip install --no-cache-dir \
      beautifulsoup4 \
      bitstring \
      capstone \
      construct \
      cryptography \
      ddddocr \
      flask-unsign \
      gmpy2 \
      httpx \
      impacket \
      lief \
      lxml \
      numpy \
      paramiko \
      pefile \
      Pillow \
      pwntools \
      pycryptodome \
      pyjwt \
      pymysql \
      pytesseract \
      redis \
      requests \
      ROPgadget \
      ropper \
      scapy \
      sympy \
      z3-solver \
    && rm -rf /opt/ctf-venv/lib/python*/site-packages/pip* /opt/ctf-venv/bin/pip* /usr/share/python-wheels \
    && /opt/ctf-venv/bin/python -c "import ddddocr, PIL, pwn; ddddocr.DdddOcr(show_ad=False)"

ENV CTF_MICRO_WORDLISTS=/usr/share/wordlists/ctf-micro

# Credential wordlists (passwords / usernames / device default creds) from
# SecLists and compact CTF micro-wordlists from muteki. Every file is pinned by
# the upstream commit AND its own sha256; the install script fails the build
# loudly on any mismatch.
#
# Placed after the apt and venv layers on purpose: editing the wordlist
# manifest must not invalidate (and force a rebuild of) the toolchain layers.
ARG SECLISTS_COMMIT=64e7d0b910015fa4e8dffa9fed7aba7d73e4673d
ARG MUTEKI_COMMIT=42aef6ea7f3af714a822710b4f350e9cf55dcd2f
# Full rockyou.txt.gz (14.3M entries, ~53 MB). Off by default: the tiered
# lists already cover realistic weak passwords, and a 14M-entry list works
# against the platform's "no brute force without evidence" rule.
ARG WITH_FULL_ROCKYOU=0
# Optional local mirror of the SecLists (and optional ctf-micro) tree, for build
# hosts that cannot reach raw.githubusercontent.com. Point it at a directory laid
# out like SecLists (e.g. /opt/seclists); the sha256 gate is unchanged either way.
ARG WORDLIST_MIRROR=""
COPY scripts/install-wordlists.sh /usr/local/bin/install-wordlists.sh
RUN chmod 0755 /usr/local/bin/install-wordlists.sh \
    && WORDLIST_MIRROR="${WORDLIST_MIRROR}" install-wordlists.sh \
    && test -s /usr/share/wordlists/passwords/common-100k.txt \
    && test -s /usr/share/wordlists/usernames/honeypot-ssh-1000.txt \
    && test -s /usr/share/wordlists/default-creds/all.txt \
    && test -s /usr/share/wordlists/ctf-micro/paths.txt \
    && test -s /usr/share/wordlists/ctf-micro/passwords.txt \
    && test -s /usr/share/wordlists/ctf-micro/usernames.txt \
    && test -s /usr/share/wordlists/ctf-micro/sqli.txt \
    && test -s /usr/share/wordlists/ctf-micro/lfi.txt \
    && test -s /usr/share/wordlists/ctf-micro/flag_hunting.txt

# Additional kernel-PoC headers/libs placed after heavy toolchain/venv/wordlist
# layers so adding C headers does not bust the 2GB upstream layer cache.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libfuse-dev \
      linux-libc-dev \
      musl-tools \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*

COPY --from=build /tmp/node /usr/local/bin/node
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/packages/core/package.json ./packages/core/package.json
COPY --from=build /app/packages/core/src ./packages/core/src
COPY --from=build /app/packages/cli/package.json ./packages/cli/package.json
COPY --from=build /app/packages/cli/src ./packages/cli/src
COPY --from=build /app/packages/web/package.json ./packages/web/package.json
COPY --from=build /app/packages/web/dist ./packages/web/dist
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /app/packages/cli/node_modules ./packages/cli/node_modules

# Concise single-file tool reference injected directly into Subagent system prompts.
COPY tools.txt /tools.txt
ENV SUISEI_TOOLS_FILE=/tools.txt

# Built-in Subagent Pi Skills (e.g. password-spray-fuzz, captcha-solver) and Skill A/B eval script.
COPY skills /opt/suisei-skills
COPY scripts/eval-skill.mjs ./scripts/eval-skill.mjs
RUN chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/cred_fuzz_gen.py \
    && chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/ssh_spray.py \
    && chmod 0755 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py \
    && chmod 0755 /opt/suisei-skills/captcha-solver/scripts/solve_captcha.py \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/linux-exploit-suggester.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/privesc_enum.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/poc_build.sh \
    && chmod 0755 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py \
    && chmod 0755 /opt/suisei-skills/config-path-fuzz/scripts/config_path_gen.py \
    && chmod 0755 /opt/suisei-skills/pivot-http-proxy/scripts/pivot_proxy.py

# Landlock fallback for the Subagent sandbox. Landlock is an LSM and needs no
# namespace, so it keeps the filesystem confined even in a container where
# bubblewrap cannot create a mount namespace. Statically linked so it does not
# depend on the image's glibc version.
COPY packages/core/src/agent/landlock/landlock-exec.c /tmp/landlock-exec.c
RUN gcc -O2 -static -o /usr/local/bin/landlock-exec /tmp/landlock-exec.c \
    && rm -f /tmp/landlock-exec.c \
    && /usr/local/bin/landlock-exec --selftest

RUN install -d -m 700 /data /root/.pi/agent \
    && node --version \
    && node -e 'import("node:sqlite")' \
    && node -e 'import("./packages/core/src/index.ts").then(() => console.log("core ok"))' \
    && node scripts/eval-skill.mjs --help > /dev/null \
    && test -f /app/packages/web/dist/index.html

EXPOSE 4317
VOLUME ["/data", "/root/.pi"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SUISEI_PORT || '4317') + '/api/settings').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/cli/src/bin.ts"]
CMD ["serve"]
