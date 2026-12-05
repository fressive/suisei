# syntax=docker/dockerfile:1

ARG RUNTIME_BASE=base

FROM ghcr.io/voidzero-dev/vite-plus:0.2.9 AS node-bin
USER root
RUN node -e 'import("node:fs").then((fs) => fs.copyFileSync(process.execPath, "/tmp/node"))' \
    && chmod 0755 /tmp/node \
    && strip --strip-unneeded /tmp/node

FROM node-bin AS build
USER root
RUN install -d -o vp -g vp /app /home/vp/.local/share/pnpm/store
USER vp
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY --chown=vp:vp packages/core/package.json packages/core/package.json
COPY --chown=vp:vp packages/cli/package.json packages/cli/package.json
COPY --chown=vp:vp packages/web/package.json packages/web/package.json
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
RUN --mount=type=cache,id=pnpm-store,uid=1000,gid=1000,target=/home/vp/.local/share/pnpm/store \
    npm_config_registry="${NPM_CONFIG_REGISTRY}" NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" \
    vp install --frozen-lockfile --filter @suisei/web...

COPY --chown=vp:vp tsconfig.base.json vite.config.ts ./
COPY --chown=vp:vp packages/web ./packages/web
RUN vp -C packages/web build \
    && test -f /app/packages/web/dist/index.html

FROM node-bin AS deps
USER root
RUN install -d -o vp -g vp /app /home/vp/.local/share/pnpm/store
USER vp
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY --chown=vp:vp packages/core/package.json packages/core/package.json
COPY --chown=vp:vp packages/cli/package.json packages/cli/package.json
COPY --chown=vp:vp packages/web/package.json packages/web/package.json
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
RUN --mount=type=cache,id=pnpm-store,uid=1000,gid=1000,target=/home/vp/.local/share/pnpm/store \
    npm_config_registry="${NPM_CONFIG_REGISTRY}" NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" \
    vp install --frozen-lockfile --prod --filter @suisei/cli... \
    && mkdir -p /app/packages/core/node_modules /app/packages/cli/node_modules \
    && find /app/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -iname 'README' -o -iname 'README.md' -o -iname 'README.txt' -o -iname 'CHANGELOG' -o -iname 'CHANGELOG.md' -o -iname 'CHANGELOG.txt' -o -iname 'HISTORY' -o -iname 'HISTORY.md' -o -iname 'HISTORY.txt' \) -delete

# Static Docker CLI client extracted once so control-plane containers can spawn
# isolated per-task sandbox containers via `/var/run/docker.sock` (zero daemon bloat).
FROM debian:bookworm-slim AS docker-cli
ARG DOCKER_CLI_VERSION=27.5.1
ARG DOCKER_CLI_AMD64_SHA256=4f798b3ee1e0140eab5bf30b0edc4e84f4cdb53255a429dc3bbae9524845d640
ARG GITHUB_MIRROR=""
RUN apt-get update && apt-get install -y --no-install-recommends binutils ca-certificates wget \
    && rm -rf /var/lib/apt/lists/* \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in \
      amd64) \
        wget -4 -q --tries=5 --timeout=30 "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_CLI_VERSION}.tgz" -O /tmp/docker.tgz \
        && echo "${DOCKER_CLI_AMD64_SHA256}  /tmp/docker.tgz" | sha256sum -c - ;; \
      arm64) \
        wget -4 -q --tries=5 --timeout=30 "https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_CLI_VERSION}.tgz" -O /tmp/docker.tgz ;; \
      *) echo "Unsupported arch: $arch" >&2 && exit 1 ;; \
    esac \
    && tar -xzOf /tmp/docker.tgz docker/docker > /tmp/docker \
    && chmod 0755 /tmp/docker \
    && strip --strip-unneeded /tmp/docker 2>/dev/null || true \
    && rm -f /tmp/docker.tgz

# Build-time Python virtualenv stage so -dev headers, pip, and build caches stay out of runtime.
FROM debian:bookworm-slim AS venv-builder
ARG PIP_INDEX_URL=https://pypi.org/simple
ENV DEBIAN_FRONTEND=noninteractive

RUN rm -f /etc/apt/apt.conf.d/docker-clean \
    && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,id=apt-cache-venv,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-venv,target=/var/lib/apt/lists,sharing=locked \
    apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      binutils \
      ca-certificates \
      gcc \
      libffi-dev \
      libgmp-dev \
      libmpc-dev \
      libmpfr-dev \
      libssl-dev \
      python3 \
      python3-dev \
      python3-pip \
      python3-venv
RUN --mount=type=cache,id=pip-cache,target=/root/.cache/pip \
    python3 -m venv /opt/ctf-venv \
    && PIP_INDEX_URL="${PIP_INDEX_URL}" /opt/ctf-venv/bin/python -m pip install --upgrade pip setuptools wheel \
    && PIP_INDEX_URL="${PIP_INDEX_URL}" /opt/ctf-venv/bin/python -m pip install \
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
    && rm -rf /opt/ctf-venv/lib/python*/site-packages/pip* /opt/ctf-venv/bin/pip* \
    && find /opt/ctf-venv -type d -name '__pycache__' -exec rm -rf {} + \
    && find /opt/ctf-venv -type d -name 'tests' -exec rm -rf {} + \
    && rm -f /opt/ctf-venv/lib/python*/site-packages/unicorn/lib/libunicorn.a \
    && for z3_lib in /opt/ctf-venv/lib/python*/site-packages/z3/lib; do \
      if [ -f "${z3_lib}/libz3.so.5.4" ] && [ -f "${z3_lib}/libz3.so" ] && [ ! -L "${z3_lib}/libz3.so" ]; then \
        ln -sf libz3.so.5.4 "${z3_lib}/libz3.so"; \
      fi; \
    done \
    && find /opt/ctf-venv -type f \( -name '*.so*' -o -perm -111 \) ! -path '*.libs/*' -exec sh -c 'for f; do strip --strip-unneeded "$f" 2>/dev/null || true; done' _ {} +

# Optional prebuilt Nekozuki CTF tricks offline corpus stage; runs in parallel with base setup.
FROM node-bin AS nekozuki-seed
USER root
WORKDIR /app
ARG NEKOZUKI_BASE_URL=""
COPY package.json pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/core/src ./packages/core/src
COPY packages/cli/package.json ./packages/cli/package.json
COPY packages/cli/src ./packages/cli/src
COPY packages/web/package.json ./packages/web/package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /app/packages/cli/node_modules ./packages/cli/node_modules
RUN mkdir -p /opt/suisei-nekozuki \
    && if [ -n "${NEKOZUKI_BASE_URL}" ]; then \
      SUISEI_HOME=/tmp/neko-seed node packages/cli/src/bin.ts nekozuki download --url "${NEKOZUKI_BASE_URL}" \
      && mv /tmp/neko-seed/plugins/nekozuki/corpus /opt/suisei-nekozuki/corpus \
      && mv /tmp/neko-seed/plugins/nekozuki/bundle.json /opt/suisei-nekozuki/bundle.json \
      && rm -rf /tmp/neko-seed \
      && test -s /opt/suisei-nekozuki/corpus/tricks.db; \
    fi

# Shared lightweight Debian tool layer used by both `sandbox` and `base`.
FROM debian:bookworm-slim AS sandbox-base
WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1 \
    SUISEI_HOME=/data \
    SUISEI_HOST=0.0.0.0 \
    SUISEI_PORT=4317 \
    SUISEI_WEB_ROOT=/app/packages/web/dist \
    SQLITE_TMPDIR=/var/tmp \
    ONELISTFORALL=/usr/share/wordlists/onelistforall.txt \
    PASSWORD_WORDLISTS=/usr/share/wordlists/passwords \
    USERNAME_WORDLISTS=/usr/share/wordlists/usernames \
    DEFAULT_CREDS_LIST=/usr/share/wordlists/default-creds/all.txt \
    CTF_MICRO_WORDLISTS=/usr/share/wordlists/ctf-micro \
    SUISEI_TOOLS_FILE=/tools.txt \
    NUCLEI_TEMPLATES_DIR=/usr/share/nuclei-templates \
    SUISEI_NEKOZUKI_BUNDLE_DIR=/opt/suisei-nekozuki \
    SUISEI_VOLLECTION_BUNDLE_DIR=/opt/suisei-vollection \
    PATH="/opt/ctf-venv/bin:${PATH}"

# System, network, database, OCR/stego, archive, and binary-triage toolchains
RUN printf 'path-exclude=/usr/share/doc/*\npath-exclude=/usr/share/man/*\npath-exclude=/usr/share/groff/*\npath-exclude=/usr/share/info/*\npath-exclude=/usr/share/lintian/*\npath-exclude=/usr/share/locale/*\npath-include=/usr/share/locale/en*\npath-include=/usr/share/locale/zh*\n' > /etc/dpkg/dpkg.cfg.d/01-nodoc \
    && rm -f /etc/apt/apt.conf.d/docker-clean \
    && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,id=apt-cache-base,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-base,target=/var/lib/apt/lists,sharing=locked \
    apt-get -o Acquire::Retries=5 update \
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
      libfuse-dev \
      libimage-exiftool-perl \
      libstdc++6 \
      linux-libc-dev \
      ltrace \
      lz4 \
      make \
      musl-tools \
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
      wget \
      whois \
      xxd \
      xz-utils \
      yara \
      zbar-tools \
      zip \
      zstd \
    && rm -rf /usr/share/doc/* /usr/share/man/* \
    && for bin in /usr/sbin/john /usr/sbin/*2john /usr/sbin/unshadow /usr/sbin/unafs; do [ -e "$bin" ] && ln -sf "$bin" /usr/local/bin/; done || true

# Standalone Web fuzzer (ffuf) and UPX unpacker
ARG GITHUB_MIRROR=""
ARG FFUF_VERSION=2.1.0
ARG FFUF_LINUX_AMD64_SHA256=fc2c82736c14dcbea4daf3d3cf3878c1c4773008ba45c2bc0fceba7d17b40bb5
ARG UPX_VERSION=5.2.0
ARG UPX_LINUX_AMD64_SHA256=3db5d3294707439db97866feab8d75d800f028f48481a40547411824da4288a1
RUN arch="$(dpkg --print-architecture)" \
    && gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=20 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=20 "${url}" -O "${out}"; } \
    && case "$arch" in \
      amd64) \
        fetch_gh "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_amd64.tar.gz" /tmp/ffuf.tar.gz \
        && echo "${FFUF_LINUX_AMD64_SHA256}  /tmp/ffuf.tar.gz" | sha256sum -c - \
        && tar -xzf /tmp/ffuf.tar.gz -C /tmp ffuf \
        && install -m 0755 /tmp/ffuf /usr/local/bin/ffuf \
        && fetch_gh "https://github.com/upx/upx/releases/download/v${UPX_VERSION}/upx-${UPX_VERSION}-amd64_linux.tar.xz" /tmp/upx.tar.xz \
        && echo "${UPX_LINUX_AMD64_SHA256}  /tmp/upx.tar.xz" | sha256sum -c - \
        && tar -xJf /tmp/upx.tar.xz -C /tmp \
        && install -m 0755 "/tmp/upx-${UPX_VERSION}-amd64_linux/upx" /usr/local/bin/upx ;; \
      arm64) \
        fetch_gh "https://github.com/ffuf/ffuf/releases/download/v${FFUF_VERSION}/ffuf_${FFUF_VERSION}_linux_arm64.tar.gz" /tmp/ffuf.tar.gz \
        && tar -xzf /tmp/ffuf.tar.gz -C /tmp ffuf \
        && install -m 0755 /tmp/ffuf /usr/local/bin/ffuf \
        && fetch_gh "https://github.com/upx/upx/releases/download/v${UPX_VERSION}/upx-${UPX_VERSION}-arm64_linux.tar.xz" /tmp/upx.tar.xz \
        && tar -xJf /tmp/upx.tar.xz -C /tmp \
        && install -m 0755 "/tmp/upx-${UPX_VERSION}-arm64_linux/upx" /usr/local/bin/upx ;; \
      *) echo "Unsupported arch: $arch" >&2 && exit 1 ;; \
    esac \
    && rm -rf /tmp/ffuf /tmp/ffuf.tar.gz "/tmp/upx-${UPX_VERSION}-"* /tmp/upx.tar.xz

# Nuclei binary & full official nuclei-templates
ARG NUCLEI_VERSION=3.11.1
ARG NUCLEI_LINUX_AMD64_SHA256=ea63d4ae232808cd7c6bc00d0142428e231fab59dae01042246097d195835ab6
ARG NUCLEI_LINUX_ARM64_SHA256=8044e3d9768ba0a744b2872c1a87e813006f013da97ca9f50f7661a4203bec07
ARG NUCLEI_TEMPLATES_VERSION=10.5.3
ARG NUCLEI_TEMPLATES_TAR_SHA256=6a4b0670b52c5186391ed41bbe26de5f14a682aa7dc37aa9bec6e896accf2be5
RUN arch="$(dpkg --print-architecture)" \
    && gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && case "$arch" in \
      amd64) \
        fetch_gh "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_amd64.zip" /tmp/nuclei.zip \
        && echo "${NUCLEI_LINUX_AMD64_SHA256}  /tmp/nuclei.zip" | sha256sum -c - ;; \
      arm64) \
        fetch_gh "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_arm64.zip" /tmp/nuclei.zip \
        && echo "${NUCLEI_LINUX_ARM64_SHA256}  /tmp/nuclei.zip" | sha256sum -c - ;; \
      *) echo "Unsupported arch: $arch" >&2 && exit 1 ;; \
    esac \
    && unzip -oq /tmp/nuclei.zip nuclei -d /tmp \
    && install -m 0755 /tmp/nuclei /usr/local/bin/nuclei \
    && rm -f /tmp/nuclei /tmp/nuclei.zip \
    && fetch_gh "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v${NUCLEI_TEMPLATES_VERSION}.tar.gz" /tmp/nuclei-templates.tar.gz \
    && echo "${NUCLEI_TEMPLATES_TAR_SHA256}  /tmp/nuclei-templates.tar.gz" | sha256sum -c - \
    && mkdir -p /usr/share/nuclei-templates /root/.config/nuclei \
    && tar -xzf /tmp/nuclei-templates.tar.gz -C /usr/share/nuclei-templates --strip-components=1 \
    && if [ -f /usr/share/nuclei-templates/.nuclei-ignore ]; then cp /usr/share/nuclei-templates/.nuclei-ignore /root/.config/nuclei/.nuclei-ignore; fi \
    && ln -sfn /usr/share/nuclei-templates /root/nuclei-templates \
    && chmod -R a+rX /usr/share/nuclei-templates \
    && rm -f /tmp/nuclei-templates.tar.gz \
    && nuclei -version > /dev/null \
    && test -d /usr/share/nuclei-templates/http/technologies \
    && test -d /usr/share/nuclei-templates/http/cves \
    && test -d /usr/share/nuclei-templates/http/vulnerabilities \
    && test -d /usr/share/nuclei-templates/http/misconfiguration \
    && test -d /usr/share/nuclei-templates/http/default-logins

# Curated compact Web enumeration wordlists (OneListForAll micro & short)
ARG ONELISTFORALL_COMMIT=32292ee62433c246826946824471d9b878b016c8
ARG ONELISTFORALL_MICRO_SHA256=a1f0cc2e9ee61dc2d7ae2679cbe1a10915d92d8fd848a1102907506954693b7a
ARG ONELISTFORALL_SHORT_SHA256=cabd3c58dc3de24ba3d18ac6ea5ff20e0bcdf352a915609f4f55bf46c9b0ebb1
RUN mkdir -p /usr/share/wordlists \
    && gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=20 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=20 --waitretry=2 "${url}" -O "${out}"; } \
    && fetch_gh \
      "https://raw.githubusercontent.com/six2dez/OneListForAll/${ONELISTFORALL_COMMIT}/onelistforallmicro.txt" \
      /usr/share/wordlists/onelistforallmicro.txt \
    && fetch_gh \
      "https://raw.githubusercontent.com/six2dez/OneListForAll/${ONELISTFORALL_COMMIT}/onelistforallshort.txt" \
      /usr/share/wordlists/onelistforallshort.txt \
    && echo "${ONELISTFORALL_MICRO_SHA256}  /usr/share/wordlists/onelistforallmicro.txt" | sha256sum -c - \
    && echo "${ONELISTFORALL_SHORT_SHA256}  /usr/share/wordlists/onelistforallshort.txt" | sha256sum -c - \
    && ln -s onelistforallshort.txt /usr/share/wordlists/onelistforall.txt

# Prebuilt Python penetration/CTF venv from venv-builder
COPY --from=venv-builder /opt/ctf-venv /opt/ctf-venv
RUN /opt/ctf-venv/bin/python -c "import bs4, bitstring, capstone, construct, cryptography, ddddocr, cv2, PIL, flask_unsign, gmpy2, httpx, impacket, lief, lxml, numpy, paramiko, pefile, pwn, Crypto, jwt, pymysql, pytesseract, redis, requests, ropper, scapy, sympy, z3; ddddocr.DdddOcr(show_ad=False)" \
    && /opt/ctf-venv/bin/z3 --version >/dev/null \
    && /opt/ctf-venv/bin/ROPgadget --version >/dev/null

# Credential wordlists from SecLists and compact CTF micro-wordlists from muteki.
ARG SECLISTS_COMMIT=64e7d0b910015fa4e8dffa9fed7aba7d73e4673d
ARG MUTEKI_COMMIT=42aef6ea7f3af714a822710b4f350e9cf55dcd2f
ARG WITH_FULL_ROCKYOU=0
ARG WORDLIST_MIRROR=""
COPY scripts/install-wordlists.sh /usr/local/bin/install-wordlists.sh
RUN chmod 0755 /usr/local/bin/install-wordlists.sh \
    && GITHUB_MIRROR="${GITHUB_MIRROR}" WORDLIST_MIRROR="${WORDLIST_MIRROR}" install-wordlists.sh \
    && test -s /usr/share/wordlists/passwords/common-100k.txt \
    && test -s /usr/share/wordlists/usernames/honeypot-ssh-1000.txt \
    && test -s /usr/share/wordlists/default-creds/all.txt \
    && test -s /usr/share/wordlists/ctf-micro/paths.txt \
    && test -s /usr/share/wordlists/ctf-micro/passwords.txt \
    && test -s /usr/share/wordlists/ctf-micro/usernames.txt \
    && test -s /usr/share/wordlists/ctf-micro/sqli.txt \
    && test -s /usr/share/wordlists/ctf-micro/lfi.txt \
    && test -s /usr/share/wordlists/ctf-micro/flag_hunting.txt

# Standalone per-task sandbox image (`docker build --target sandbox -t suisei-sandbox:latest .`):
# shares the lightweight Debian pentest/reverse toolchain + skills without Node.js,
# WebUI, or the 1.17 GB Vollection database.
FROM sandbox-base AS sandbox
WORKDIR /workspace
COPY skills /opt/suisei-skills
RUN chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/cred_fuzz_gen.py \
    && chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/ssh_spray.py \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/linux-exploit-suggester.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/privesc_enum.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/poc_build.sh \
    && chmod 0755 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py \
    && chmod 0755 /opt/suisei-skills/asset-discovery/scripts/nuclei_probe.py \
    && chmod 0755 /opt/suisei-skills/config-path-fuzz/scripts/config_path_gen.py
CMD ["sleep", "infinity"]

# Heavy foundation image (`docker build --target base -t suisei-base:latest .`).
# When `RUNTIME_BASE=suisei-base:latest`, application rebuilds skip all layers below.
FROM sandbox-base AS base

# Node.js runtime binary and prebuilt offline intel bundles
COPY --from=node-bin /tmp/node /usr/local/bin/node
COPY --from=nekozuki-seed /opt/suisei-nekozuki /opt/suisei-nekozuki
RUN --mount=type=bind,source=vendor,target=/tmp/vendor \
    if [ ! -s /opt/suisei-nekozuki/corpus/tricks.db ] && [ -f /tmp/vendor/nekozuki-bundle.tar.zst ]; then \
      mkdir -p /opt/suisei-nekozuki \
      && tar --zstd -xf /tmp/vendor/nekozuki-bundle.tar.zst -C /opt/suisei-nekozuki \
      && chmod -R a+rX /opt/suisei-nekozuki \
      && test -s /opt/suisei-nekozuki/corpus/tricks.db; \
    fi \
    && if [ -f /tmp/vendor/vollection-packages-all.tar.zst ]; then \
      mkdir -p /opt/suisei-vollection \
      && tar --zstd -xf /tmp/vendor/vollection-packages-all.tar.zst -C /opt/suisei-vollection \
      && chmod -R a+rX /opt/suisei-vollection \
      && test -s /opt/suisei-vollection/collected_vulnerabilities.db; \
    fi

# Fast application runtime layer (rebuilds only code/deps/skills when RUNTIME_BASE=suisei-base:latest)
FROM ${RUNTIME_BASE} AS runtime
WORKDIR /app

COPY --from=docker-cli /tmp/docker /usr/local/bin/docker

COPY package.json pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/core/src ./packages/core/src
COPY packages/cli/package.json ./packages/cli/package.json
COPY packages/cli/src ./packages/cli/src
COPY packages/web/package.json ./packages/web/package.json
COPY --from=build /app/packages/web/dist ./packages/web/dist
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /app/packages/cli/node_modules ./packages/cli/node_modules

# Concise single-file tool reference injected directly into Subagent system prompts.
COPY tools.txt /tools.txt

# Built-in Subagent Pi Skills, eval script, and container startup scripts.
COPY skills /opt/suisei-skills
COPY scripts/eval-skill.mjs ./scripts/eval-skill.mjs
COPY scripts/tsec-bench-bootstrap.mjs ./scripts/tsec-bench-bootstrap.mjs
COPY scripts/docker-entrypoint.sh /usr/local/bin/suisei-entrypoint.sh
RUN chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/cred_fuzz_gen.py \
    && chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/ssh_spray.py \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/linux-exploit-suggester.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/privesc_enum.sh \
    && chmod 0755 /opt/suisei-skills/linux-exploit-suggester/scripts/poc_build.sh \
    && chmod 0755 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py \
    && chmod 0755 /opt/suisei-skills/asset-discovery/scripts/nuclei_probe.py \
    && chmod 0755 /opt/suisei-skills/config-path-fuzz/scripts/config_path_gen.py \
    && chmod 0755 /usr/local/bin/suisei-entrypoint.sh ./scripts/tsec-bench-bootstrap.mjs

# Landlock fallback for the Subagent sandbox.
COPY packages/core/src/agent/landlock/landlock-exec.c /tmp/landlock-exec.c
RUN gcc -O2 -static -o /usr/local/bin/landlock-exec /tmp/landlock-exec.c \
    && rm -f /tmp/landlock-exec.c \
    && /usr/local/bin/landlock-exec --selftest

RUN install -d -m 700 /data /root/.pi/agent \
    && node --version \
    && node -e 'import("node:sqlite")' \
    && node -e 'import("./packages/core/src/index.ts").then(() => console.log("core ok"))' \
    && node scripts/eval-skill.mjs --help > /dev/null \
    && node scripts/tsec-bench-bootstrap.mjs --help > /dev/null \
    && test -f /app/packages/web/dist/index.html

EXPOSE 4317
VOLUME ["/data", "/root/.pi"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SUISEI_PORT || '4317') + '/api/settings').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/suisei-entrypoint.sh"]
CMD ["serve"]
