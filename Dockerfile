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

# Build-time Python virtualenv stage so -dev headers and build caches stay out of runtime (pip kept for runtime extras).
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
      cmake \
      g++ \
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
      aiohttp \
      androguard \
      beautifulsoup4 \
      bitstring \
      bloodyad \
      capstone \
      coercer \
      colorama \
      construct \
      cprint \
      cryptography \
      ddddocr \
      dill \
      dnspython \
      ecdsa \
      eth-abi \
      eth-account \
      flask-unsign \
      frida-tools \
      gguf \
      gmpy2 \
      httpx \
      impacket \
      javaobj-py3 \
      keystone-engine \
      ldap3 \
      lief \
      lxml \
      numpy \
      paramiko \
      pefile \
      Pillow \
      pwntools \
      pycryptodome \
      pycryptodomex \
      pyjwt \
      pymysql \
      pytesseract \
      pyyaml \
      ratelimit \
      redis \
      requests \
      requests-toolbelt \
      ROPgadget \
      ropper \
      safetensors \
      scapy \
      scipy \
      sympy \
      ten \
      termcolor \
      web3 \
      websocket-client \
      z3-solver \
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
    SUISEI_KNOWLEDGE_DIR=/opt/knowledge \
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
      libmono-microsoft-csharp4.0-cil \
      libmono-system-data4.0-cil \
      libmono-system-drawing4.0-cil \
      libmono-system-identitymodel4.0-cil \
      libmono-system-runtime-serialization-formatters-soap4.0-cil \
      libmono-system-runtime-serialization4.0-cil \
      libmono-system-transactions4.0-cil \
      libmono-system-web-extensions4.0-cil \
      libmono-system-web4.0-cil \
      libmono-system-windows-forms4.0-cil \
      libstdc++6 \
      linux-libc-dev \
      ltrace \
      lz4 \
      make \
      mono-runtime \
      musl-tools \
      nasm \
      netcat-openbsd \
      nmap \
      openjdk-17-jdk-headless \
      openssh-client \
      openssl \
      openvpn \
      optipng \
      outguess \
      p7zip-full \
      patchelf \
      php-cli \
      pngcheck \
      pngcrush \
      postgresql-client \
      procps \
      python3 \
      qrencode \
      redis-tools \
      ripgrep \
      samba-common-bin \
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
      graphviz \
      qemu-user-static \
      rlwrap \
      vim \
      zsh \
    && rm -rf /usr/share/doc/* /usr/share/man/* \
    && for bin in /usr/sbin/john /usr/sbin/*2john /usr/sbin/unshadow /usr/sbin/unafs; do [ -e "$bin" ] && ln -sf "$bin" /usr/local/bin/; done || true

# Standalone Web fuzzer (ffuf) and UPX unpacker
ARG GITHUB_MIRROR=""
ARG PIP_INDEX_URL=https://pypi.org/simple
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

# Java decompiler (CFR), Java serialization/gadget CLI (java-chains-cli), and ysoserial generator
ARG CFR_VERSION=0.152
ARG CFR_JAR_SHA256=f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2
ARG JAVA_CHAINS_VERSION=2.0.2
ARG JAVA_CHAINS_CLI_TAR_SHA256=38146b484b500d58393a90165fa04bb136075eb9d85270bb938949459ad7d14e
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && mkdir -p /opt/cfr /opt/java-chains \
    && fetch_gh "https://github.com/leibnitz27/cfr/releases/download/${CFR_VERSION}/cfr-${CFR_VERSION}.jar" /opt/cfr/cfr.jar \
    && echo "${CFR_JAR_SHA256}  /opt/cfr/cfr.jar" | sha256sum -c - \
    && chmod 0644 /opt/cfr/cfr.jar \
    && printf '#!/bin/sh\nexec java -jar /opt/cfr/cfr.jar "$@"\n' > /usr/local/bin/cfr \
    && chmod 0755 /usr/local/bin/cfr \
    && fetch_gh "https://github.com/vulhub/java-chains/releases/download/v${JAVA_CHAINS_VERSION}/java-chains-cli-${JAVA_CHAINS_VERSION}.tar.gz" /tmp/java-chains-cli.tar.gz \
    && echo "${JAVA_CHAINS_CLI_TAR_SHA256}  /tmp/java-chains-cli.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/java-chains-cli.tar.gz -C /opt/java-chains \
    && rm -f /tmp/java-chains-cli.tar.gz \
    && chmod -R a+rX /opt/java-chains \
    && printf '%s\n' \
      '#!/bin/sh' \
      'exec java \' \
      '  --add-opens=java.base/java.lang=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.lang.reflect=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.lang.invoke=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.io=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.net=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.util=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.util.concurrent=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.security=ALL-UNNAMED \' \
      '  --add-opens=java.base/sun.reflect.annotation=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xalan.internal.xsltc.trax=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xalan.internal.xsltc.runtime=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xerces.internal.dom=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/java.awt=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/java.beans.beancontext=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.event=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.table=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.text=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.undo=ALL-UNNAMED \' \
      '  --add-opens=java.management/javax.management=ALL-UNNAMED \' \
      '  --add-opens=java.management/javax.management.openmbean=ALL-UNNAMED \' \
      '  --add-opens=java.naming/javax.naming=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/java.rmi.server=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/sun.rmi.server=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/sun.rmi.transport=ALL-UNNAMED \' \
      '  --add-opens=java.sql/java.sql=ALL-UNNAMED \' \
      '  --add-opens=java.sql.rowset/com.sun.rowset=ALL-UNNAMED \' \
      '  -jar /opt/java-chains/java-chains-cli.jar "$@"' \
      > /usr/local/bin/java-chains \
    && chmod 0755 /usr/local/bin/java-chains \
    && ln -sfn /usr/local/bin/java-chains /usr/local/bin/chains \
    && ln -sfn /usr/local/bin/java-chains /usr/local/bin/java-chains-cli \
    && java -version >/dev/null 2>&1 \
    && cfr --help >/dev/null \
    && java-chains ai bootstrap --execution local --json >/dev/null

# ysoserial: offline Java deserialization gadget generator.
# The upstream jar targets JDK 8; on JDK 17+ its reflective bytecode grafting requires the
# `--add-opens` / `--add-exports` allowlist encoded in the wrapper script below.
ARG YSOSERIAL_VERSION=0.0.6
ARG YSOSERIAL_ALL_JAR_SHA256=2c9bddd6a1a4ec66c1078ea97dacb61eb66d1c41aec7b6d21e3c72214ce170f1
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && mkdir -p /opt/ysoserial \
    && fetch_gh "https://github.com/frohoff/ysoserial/releases/download/v${YSOSERIAL_VERSION}/ysoserial-all.jar" /opt/ysoserial/ysoserial-all.jar \
    && echo "${YSOSERIAL_ALL_JAR_SHA256}  /opt/ysoserial/ysoserial-all.jar" | sha256sum -c - \
    && chmod 0644 /opt/ysoserial/ysoserial-all.jar \
    && printf '%s\n' \
      '#!/bin/sh' \
      'exec java \' \
      '  --add-opens=java.base/java.lang=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.lang.reflect=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.lang.invoke=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.io=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.net=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.util=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.util.concurrent=ALL-UNNAMED \' \
      '  --add-opens=java.base/java.security=ALL-UNNAMED \' \
      '  --add-opens=java.base/sun.reflect.annotation=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xalan.internal.xsltc.trax=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xalan.internal.xsltc.runtime=ALL-UNNAMED \' \
      '  --add-opens=java.xml/com.sun.org.apache.xerces.internal.dom=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/java.awt=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/java.beans.beancontext=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.event=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.table=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.text=ALL-UNNAMED \' \
      '  --add-opens=java.desktop/javax.swing.undo=ALL-UNNAMED \' \
      '  --add-opens=java.management/javax.management=ALL-UNNAMED \' \
      '  --add-opens=java.management/javax.management.openmbean=ALL-UNNAMED \' \
      '  --add-opens=java.naming/javax.naming=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/java.rmi.server=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/sun.rmi.server=ALL-UNNAMED \' \
      '  --add-opens=java.rmi/sun.rmi.transport=ALL-UNNAMED \' \
      '  --add-opens=java.sql/java.sql=ALL-UNNAMED \' \
      '  --add-opens=java.sql.rowset/com.sun.rowset=ALL-UNNAMED \' \
      '  --add-exports=java.rmi/sun.rmi.transport.tcp=ALL-UNNAMED \' \
      '  --add-exports=java.rmi/sun.rmi.transport=ALL-UNNAMED \' \
      '  --add-exports=java.rmi/sun.rmi.server=ALL-UNNAMED \' \
      '  -jar /opt/ysoserial/ysoserial-all.jar "$@"' \
      > /usr/local/bin/ysoserial \
    && chmod 0755 /usr/local/bin/ysoserial \
    && ysoserial 2>&1 | grep -q 'Available payload types' \
    && ysoserial CommonsCollections6 'id' > /tmp/ysoserial-selfcheck.bin \
    && test -s /tmp/ysoserial-selfcheck.bin \
    && head -c 4 /tmp/ysoserial-selfcheck.bin | xxd -p | grep -qi '^aced0005' \
    && rm -f /tmp/ysoserial-selfcheck.bin

# Android / DEX reverse-engineering toolchain (pure Java / shell, cross-arch)
ARG JADX_VERSION=1.5.7
ARG JADX_ZIP_SHA256=1755e4242ade71a077438723689f404079592ec7764a3a0572f98fef94ebcbf3
ARG APKTOOL_VERSION=3.0.3
ARG APKTOOL_JAR_SHA256=dbf930b076c6b9be08d57c449cacefc3bdd6b71ebd59b3066fc0e1f5b14f9423
ARG DEX2JAR_VERSION=2.4
ARG DEX_TOOLS_ZIP_SHA256=ee7c45eb3c1d2474a6145d8d447e651a736a22d9664b6d3d3be5a5a817dda23a
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && mkdir -p /opt/jadx /opt/apktool /opt/dex-tools \
    && fetch_gh "https://github.com/skylot/jadx/releases/download/v${JADX_VERSION}/jadx-${JADX_VERSION}.zip" /tmp/jadx.zip \
    && echo "${JADX_ZIP_SHA256}  /tmp/jadx.zip" | sha256sum -c - \
    && unzip -oq /tmp/jadx.zip -d /opt/jadx \
    && chmod 0755 /opt/jadx/bin/jadx \
    && ln -sf /opt/jadx/bin/jadx /usr/local/bin/jadx \
    && rm -f /tmp/jadx.zip /opt/jadx/bin/*.bat /opt/jadx/bin/jadx-gui* \
    && fetch_gh "https://github.com/iBotPeaches/Apktool/releases/download/v${APKTOOL_VERSION}/apktool_${APKTOOL_VERSION}.jar" /opt/apktool/apktool.jar \
    && echo "${APKTOOL_JAR_SHA256}  /opt/apktool/apktool.jar" | sha256sum -c - \
    && chmod 0644 /opt/apktool/apktool.jar \
    && printf '#!/bin/sh\nexec java -jar /opt/apktool/apktool.jar "$@"\n' > /usr/local/bin/apktool \
    && chmod 0755 /usr/local/bin/apktool \
    && fetch_gh "https://github.com/pxb1988/dex2jar/releases/download/v${DEX2JAR_VERSION}/dex-tools-v${DEX2JAR_VERSION}.zip" /tmp/dex-tools.zip \
    && echo "${DEX_TOOLS_ZIP_SHA256}  /tmp/dex-tools.zip" | sha256sum -c - \
    && unzip -oq /tmp/dex-tools.zip -d /tmp \
    && mv "/tmp/dex-tools-v${DEX2JAR_VERSION}"/* /opt/dex-tools/ \
    && rm -rf "/tmp/dex-tools-v${DEX2JAR_VERSION}" /tmp/dex-tools.zip /opt/dex-tools/*.bat \
    && chmod 0755 /opt/dex-tools/*.sh \
    && for s in /opt/dex-tools/d2j-*.sh; do ln -sf "$s" "/usr/local/bin/$(basename "$s" .sh)"; done \
    && jadx --version >/dev/null \
    && apktool --version >/dev/null \
    && test -x /usr/local/bin/d2j-dex2jar \
    && test -x /usr/local/bin/d2j-baksmali \
    && php -v >/dev/null

# Java security tooling beyond ysoserial: JNDI/LDAP/RMI exploit servers, RMI scanner, serialization dumper.
# `openjdk-17-jdk-headless` (installed above) provides javac/jar/jmod so agents can compile
# custom ObjectFactory / Reference / test classes at runtime.
ARG JNDI_EXPLOIT_VERSION=1.0
ARG JNDI_EXPLOIT_JAR_SHA256=53517fdc0d386c7dfd4546e9e83150f85dab0662dbcaf9bf0f9dd82fab3a07e9
ARG RMG_VERSION=5.1.0
ARG RMG_JAR_SHA256=437d04da9a3af2c6148ed203192f44688f4481bf8cd385f4a6ed5590000436e4
ARG SERDUMP_VERSION=1.14
ARG SERDUMP_JAR_SHA256=14a28514a74909279081f4fceb1402ebc72cf12904316b03edc02c307275d823
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && mkdir -p /opt/java-tools \
    && fetch_gh "https://github.com/welk1n/JNDI-Injection-Exploit/releases/download/v${JNDI_EXPLOIT_VERSION}/JNDI-Injection-Exploit-1.0-SNAPSHOT-all.jar" /opt/java-tools/jndi-exploit.jar \
    && echo "${JNDI_EXPLOIT_JAR_SHA256}  /opt/java-tools/jndi-exploit.jar" | sha256sum -c - \
    && fetch_gh "https://github.com/qtc-de/remote-method-guesser/releases/download/v${RMG_VERSION}/rmg-${RMG_VERSION}-jar-with-dependencies.jar" /opt/java-tools/rmg.jar \
    && echo "${RMG_JAR_SHA256}  /opt/java-tools/rmg.jar" | sha256sum -c - \
    && fetch_gh "https://github.com/NickstaDB/SerializationDumper/releases/download/v${SERDUMP_VERSION}/SerializationDumper-v${SERDUMP_VERSION}.jar" /opt/java-tools/serdump.jar \
    && echo "${SERDUMP_JAR_SHA256}  /opt/java-tools/serdump.jar" | sha256sum -c - \
    && chmod 0644 /opt/java-tools/*.jar \
    && printf '#!/bin/sh\nexec java -jar /opt/java-tools/jndi-exploit.jar "$@"\n' > /usr/local/bin/jndi-exploit \
    && printf '#!/bin/sh\nexec java -jar /opt/java-tools/rmg.jar "$@"\n' > /usr/local/bin/rmg \
    && printf '#!/bin/sh\nexec java -jar /opt/java-tools/serdump.jar "$@"\n' > /usr/local/bin/serdump \
    && chmod 0755 /usr/local/bin/jndi-exploit /usr/local/bin/rmg /usr/local/bin/serdump \
    && java -jar /opt/java-tools/serdump.jar 2>&1 | grep -q 'SerializationDumper' \
    && rmg --help 2>&1 | grep -q 'remote-method-guesser' \
    && command -v javac && javac -version && jar --version \
    && test -f "$(dirname "$(readlink -f "$(command -v javac)")")/jmod"

# ysoserial.net (.NET deserialization gadgets, run via mono). Many upstream gadgets depend on
# WPF (PresentationCore) which Mono lacks, so only a subset works on Linux; see the
# java-deserialization skill for the verified-working gadget list.
ARG YSOSERIAL_NET_VERSION=1.36
ARG YSOSERIAL_NET_ZIP=ysoserial-1dba9c4416ba6e79b6b262b758fa75e2ee9008e9.zip
ARG YSOSERIAL_NET_ZIP_SHA256=7d109bc2f025a1caceb0c9deceb91d75c893bccf8d61dd9d3ede10dbe16f2d71
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && mkdir -p /opt/ysoserial-net \
    && fetch_gh "https://github.com/pwntester/ysoserial.net/releases/download/v${YSOSERIAL_NET_VERSION}/${YSOSERIAL_NET_ZIP}" /tmp/ysnet.zip \
    && echo "${YSOSERIAL_NET_ZIP_SHA256}  /tmp/ysnet.zip" | sha256sum -c - \
    && unzip -oq /tmp/ysnet.zip -d /tmp/ysnet-extract \
    && cp -a /tmp/ysnet-extract/Release/. /opt/ysoserial-net/ \
    && rm -rf /tmp/ysnet.zip /tmp/ysnet-extract \
    && chmod -R a+rX /opt/ysoserial-net \
    && printf '%s\n' \
      '#!/bin/sh' \
      'exec mono /opt/ysoserial-net/ysoserial.exe "$@"' \
      > /usr/local/bin/ysoserial-net \
    && chmod 0755 /usr/local/bin/ysoserial-net \
    && ysoserial-net --help 2>&1 | grep -q 'ysoserial.net generates' \
    && ysoserial-net -g TypeConfuseDelegateMono -f BinaryFormatter -c 'calc' -o raw > /tmp/ysnet-selfcheck.bin 2>/dev/null \
    && test -s /tmp/ysnet-selfcheck.bin \
    && rm -f /tmp/ysnet-selfcheck.bin

# Red-team / recon binaries ported from CyberPenda (ProjectDiscovery suite, XSS/cloud/AD helpers).
# Pinned by version + SHA256 per architecture; the fetch_gh helper honours GITHUB_MIRROR.
ARG SUBFINDER_VERSION=2.17.0
ARG SUBFINDER_AMD64_SHA256=a39c3e5c7a26ef3c430915c4d6cbf7716a00f26769a75e9405aba796142eba37
ARG SUBFINDER_ARM64_SHA256=24913d49dddc1d3a5e99a4a7580da5be980959b9415b96f52c4f7f4124392190
ARG NAABU_VERSION=2.8.0
ARG NAABU_AMD64_SHA256=6b93fd5d512fc571398cc1c3aae47afcd8573741a4cb9245ff6b30e88700b2e7
ARG NAABU_ARM64_SHA256=855d3d383183ff9d8549f889cfb4c0530882942973d1dfa7a19d34c0345901dc
ARG HTTPX_VERSION=1.13.0
ARG HTTPX_AMD64_SHA256=8abb0789135f08b6f22033a3dd0506e5ac921634c938cc6f1f72416ebe76e4ec
ARG HTTPX_ARM64_SHA256=57884c6a5d04d82eff35ee31a14996536f79ce9b7acccaa39a3d110ce8ab8b7d
ARG KATANA_VERSION=1.9.0
ARG KATANA_AMD64_SHA256=143281b738bfc745469447930529c085ac84122cf5c94ed25ed54542f1a8f59f
ARG KATANA_ARM64_SHA256=363fcda8823f246bab8a3ede695dd4432c22dfd2a5a958ce653e28e32e2e13db
ARG DALFOX_VERSION=3.3.0
ARG DALFOX_AMD64_SHA256=7b6deb400cda5a100b7a8978e46ef974133df61e9ad1df5ed014c37093037a1c
ARG DALFOX_ARM64_SHA256=2af849a6fbeb28326d6e52d0f3e3684e5afd0b789302d84717aa64fe50d752e5
ARG KERBRUTE_VERSION=1.0.3
ARG KERBRUTE_AMD64_SHA256=710a9d2653c8bd3689e451778dab9daec0de4c4c75f900788ccf23ef254b122a
ARG CLOUDFOX_VERSION=2.0.5
ARG CLOUDFOX_AMD64_SHA256=3cdc5a1a94ff14eb8df04d3dc8f9eca7db232a1315ceb8a7de26e4cb13e32fd5
ARG CLOUDFOX_ARM64_SHA256=fcebd90329a8bb2f61c00cfb131572a44483251da532f1363a0ceb56541cd4ca
ARG CHISEL_VERSION=1.12.0
ARG CHISEL_AMD64_SHA256=f3f180f1d93aa72cce4e6386f98cc06569a0146fbd65eb4423cf83e6434bcfe6
ARG CHISEL_ARM64_SHA256=2ec6152cd2c74fe0146d4d79e4e7aa174521368c56e433d55e023a92ea404ec3
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_AMD64_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_ARM64_SHA256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
RUN arch="$(dpkg --print-architecture)" \
    && gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && case "$arch" in \
      amd64) PD_ARCH=amd64 ; DX_ARCH=x86_64 ; SF_SHA="${SUBFINDER_AMD64_SHA256}" ; NA_SHA="${NAABU_AMD64_SHA256}" ; HX_SHA="${HTTPX_AMD64_SHA256}" ; KA_SHA="${KATANA_AMD64_SHA256}" ; DX_SHA="${DALFOX_AMD64_SHA256}" ; CF_SHA="${CLOUDFOX_AMD64_SHA256}" ; CH_SHA="${CHISEL_AMD64_SHA256}" ; GL_SHA="${GITLEAKS_AMD64_SHA256}" ; CF_ZIP=cloudfox-linux-amd64.zip ; GL_ASSET="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" ;; \
      arm64) PD_ARCH=arm64 ; DX_ARCH=aarch64 ; SF_SHA="${SUBFINDER_ARM64_SHA256}" ; NA_SHA="${NAABU_ARM64_SHA256}" ; HX_SHA="${HTTPX_ARM64_SHA256}" ; KA_SHA="${KATANA_ARM64_SHA256}" ; DX_SHA="${DALFOX_ARM64_SHA256}" ; CF_SHA="${CLOUDFOX_ARM64_SHA256}" ; CH_SHA="${CHISEL_ARM64_SHA256}" ; GL_SHA="${GITLEAKS_ARM64_SHA256}" ; CF_ZIP=cloudfox-linux-arm64.zip ; GL_ASSET="gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz" ;; \
      *) echo "Unsupported arch: $arch" >&2 && exit 1 ;; \
    esac \
    && projectdiscovery_install() { \
         name="$1"; ver="$2"; sha="$3"; \
         fetch_gh "https://github.com/projectdiscovery/${name}/releases/download/v${ver}/${name}_${ver}_linux_${PD_ARCH}.zip" "/tmp/${name}.zip" \
         && echo "${sha}  /tmp/${name}.zip" | sha256sum -c - \
         && unzip -oq "/tmp/${name}.zip" "${name}" -d /tmp \
         && install -m 0755 "/tmp/${name}" "/usr/local/bin/${name}" \
         && rm -f "/tmp/${name}" "/tmp/${name}.zip"; \
       } \
    && projectdiscovery_install subfinder "${SUBFINDER_VERSION}" "${SF_SHA}" \
    && projectdiscovery_install naabu "${NAABU_VERSION}" "${NA_SHA}" \
    && projectdiscovery_install httpx "${HTTPX_VERSION}" "${HX_SHA}" \
    && projectdiscovery_install katana "${KATANA_VERSION}" "${KA_SHA}" \
    && fetch_gh "https://github.com/hahwul/dalfox/releases/download/v${DALFOX_VERSION}/dalfox-v${DALFOX_VERSION}-linux-${DX_ARCH}.tar.gz" /tmp/dalfox.tar.gz \
    && echo "${DX_SHA}  /tmp/dalfox.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/dalfox.tar.gz -C /tmp \
    && install -m 0755 "$(find /tmp -maxdepth 2 -type f -name dalfox | head -1)" /usr/local/bin/dalfox \
    && rm -rf /tmp/dalfox /tmp/dalfox.tar.gz \
    && fetch_gh "https://github.com/BishopFox/cloudfox/releases/download/v${CLOUDFOX_VERSION}/${CF_ZIP}" /tmp/cloudfox.zip \
    && echo "${CF_SHA}  /tmp/cloudfox.zip" | sha256sum -c - \
    && unzip -oq /tmp/cloudfox.zip cloudfox/cloudfox -d /tmp \
    && install -m 0755 /tmp/cloudfox/cloudfox /usr/local/bin/cloudfox \
    && rm -rf /tmp/cloudfox /tmp/cloudfox.zip \
    && fetch_gh "https://github.com/jpillora/chisel/releases/download/v${CHISEL_VERSION}/chisel_${CHISEL_VERSION}_linux_${PD_ARCH}.gz" /tmp/chisel.gz \
    && echo "${CH_SHA}  /tmp/chisel.gz" | sha256sum -c - \
    && gunzip -c /tmp/chisel.gz > /usr/local/bin/chisel \
    && chmod 0755 /usr/local/bin/chisel \
    && rm -f /tmp/chisel.gz \
    && fetch_gh "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${GL_ASSET}" /tmp/gitleaks.tar.gz \
    && echo "${GL_SHA}  /tmp/gitleaks.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gitleaks.tar.gz -C /tmp gitleaks \
    && install -m 0755 /tmp/gitleaks /usr/local/bin/gitleaks \
    && rm -f /tmp/gitleaks /tmp/gitleaks.tar.gz \
    && if [ "$arch" = "amd64" ]; then \
         fetch_gh "https://github.com/ropnop/kerbrute/releases/download/v${KERBRUTE_VERSION}/kerbrute_linux_amd64" /tmp/kerbrute \
         && echo "${KERBRUTE_AMD64_SHA256}  /tmp/kerbrute" | sha256sum -c - \
         && install -m 0755 /tmp/kerbrute /usr/local/bin/kerbrute \
         && rm -f /tmp/kerbrute; \
       fi \
    && subfinder -version >/dev/null 2>&1 || true \
    && httpx -version >/dev/null 2>&1 || true \
    && katana -version >/dev/null 2>&1 || true \
    && naabu -version >/dev/null 2>&1 || true \
    && dalfox --help >/dev/null \
    && chisel --version >/dev/null \
    && gitleaks version >/dev/null

# Active-Directory / Windows enumeration helpers ported from CyberPenda.
# enum4linux-ng is not on PyPI or Debian, so install it from a pinned upstream tag
# into /opt and expose a wrapper backed by the shared ctf-venv (which provides the
# ldap3/impacket dependencies via other packages). bloodyad/coercer are installed
# into the ctf-venv by the venv-builder stage.
ARG ENUM4LINUXNG_VERSION=1.3.10
ARG ENUM4LINUXNG_TAR_SHA256=563235acd56278dbcc405e436d78cf29eaa55dc83b11b6c38d46077198f6a427
RUN arch="$(dpkg --print-architecture)" \
    && gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && fetch_gh "https://github.com/cddmp/enum4linux-ng/archive/refs/tags/v${ENUM4LINUXNG_VERSION}.tar.gz" /tmp/enum4linux-ng.tar.gz \
    && echo "${ENUM4LINUXNG_TAR_SHA256}  /tmp/enum4linux-ng.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/enum4linux-ng \
    && tar -xzf /tmp/enum4linux-ng.tar.gz -C /opt/enum4linux-ng --strip-components=1 \
    && rm -f /tmp/enum4linux-ng.tar.gz \
    && chmod -R a+rX /opt/enum4linux-ng \
    && printf '#!/bin/sh\nexec /opt/ctf-venv/bin/python /opt/enum4linux-ng/enum4linux-ng.py "$@"\n' > /usr/local/bin/enum4linux-ng \
    && chmod 0755 /usr/local/bin/enum4linux-ng

# jwt_tool (JWT tampering/forgery) and GEF (gdb GDB enhanced features) from CyberPenda.
# Python dependencies for jwt_tool are preinstalled in venv-builder; both wrappers are
# smoke-tested below once /opt/ctf-venv is copied in.
ARG JWT_TOOL_VERSION=2.3.0
ARG GEF_VERSION=2026.01
RUN gh_prefix="" \
    && if [ -n "${GITHUB_MIRROR}" ]; then gh_prefix="${GITHUB_MIRROR%/}/"; fi \
    && fetch_gh() { url="$1"; out="$2"; if [ -n "${gh_prefix}" ] && wget -4 -q --tries=3 --timeout=30 --waitretry=2 "${gh_prefix}${url}" -O "${out}"; then return 0; fi; wget -4 -q --tries=5 --timeout=30 --waitretry=2 "${url}" -O "${out}"; } \
    && fetch_gh "https://github.com/ticarpi/jwt_tool/archive/refs/tags/v${JWT_TOOL_VERSION}.tar.gz" /tmp/jwt_tool.tar.gz \
    && mkdir -p /opt/jwt_tool \
    && tar -xzf /tmp/jwt_tool.tar.gz -C /opt/jwt_tool --strip-components=1 \
    && rm -f /tmp/jwt_tool.tar.gz \
    && chmod -R a+rX /opt/jwt_tool \
    && printf '#!/bin/sh\nexec /opt/ctf-venv/bin/python /opt/jwt_tool/jwt_tool.py "$@"\n' > /usr/local/bin/jwt_tool \
    && chmod 0755 /usr/local/bin/jwt_tool \
    && fetch_gh "https://github.com/hugsy/gef/archive/refs/tags/${GEF_VERSION}.tar.gz" /tmp/gef.tar.gz \
    && mkdir -p /opt/gef \
    && tar -xzf /tmp/gef.tar.gz -C /opt/gef --strip-components=1 \
    && rm -f /tmp/gef.tar.gz \
    && chmod -R a+rX /opt/gef \
    && test -f /opt/gef/gef.py \
    && printf 'source /opt/gef/gef.py\n' > /root/.gdbinit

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
RUN /opt/ctf-venv/bin/python -c "import aiohttp, androguard, bs4, bitstring, capstone, construct, cryptography, ddddocr, dill, cv2, PIL, ecdsa, eth_abi, eth_account, flask_unsign, gguf, gmpy2, httpx, impacket, javaobj, keystone, lief, lxml, numpy, paramiko, pefile, pwn, Crypto, Cryptodome, jwt, pymysql, pytesseract, ratelimit, redis, requests, ropper, safetensors, scapy, scipy, sympy, ten, termcolor, web3, websocket, z3, ldap3, yaml, dns, colorama; ddddocr.DdddOcr(show_ad=False)" \
    && /opt/ctf-venv/bin/python -c "import bloodyAD, coercer" \
    && /opt/ctf-venv/bin/pip --version >/dev/null \
    && /opt/ctf-venv/bin/z3 --version >/dev/null \
    && /opt/ctf-venv/bin/ROPgadget --version >/dev/null \
    && enum4linux-ng --help >/dev/null \
    && jwt_tool -h >/dev/null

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

# Offline knowledge baseline: HackTricks methodology, PayloadsAllTheThings
# technique/payload references, and a curated SecLists subset. Read-only
# reference material for attack work, searchable with `pentest-knowledge-lookup`.
COPY scripts/install-knowledge-baseline.sh /usr/local/bin/install-knowledge-baseline.sh
COPY scripts/pentest-knowledge-lookup.sh /usr/local/bin/pentest-knowledge-lookup
RUN chmod 0755 /usr/local/bin/install-knowledge-baseline.sh /usr/local/bin/pentest-knowledge-lookup \
    && GITHUB_MIRROR="${GITHUB_MIRROR}" install-knowledge-baseline.sh \
    && test -s /opt/knowledge/hacktricks/src/SUMMARY.md \
    && test -s "/opt/knowledge/payloads-all-the-things/SQL Injection/README.md" \
    && test -s /opt/knowledge/wordlists/web/common.txt \
    && pentest-knowledge-lookup --list >/dev/null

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
    && chmod 0755 /opt/suisei-skills/config-path-fuzz/scripts/config_path_gen.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/blind-cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/roundcube-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/cosmicsting-cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/ocr/scripts/preprocess_image.py \
    && chmod 0755 /opt/suisei-skills/java-deserialization/scripts/jndi_ref_probe.py
CMD ["sleep", "infinity"]

# Heavy foundation image (`docker build --target base -t suisei-base:latest .`).
# When `RUNTIME_BASE=suisei-base:latest`, application rebuilds skip all layers below.
FROM sandbox-base AS base

# Node.js runtime binary and prebuilt offline intel bundles
COPY --from=node-bin /tmp/node /usr/local/bin/node
COPY --from=nekozuki-seed /opt/suisei-nekozuki /opt/suisei-nekozuki
# The Vollection bundle is ~1.2 GB unpacked. Keeping it compressed in the image
# and unpacking it once into a mounted volume keeps the image layer small and
# stable: the archive never changes between builds, so a registry push only
# ships the changed application layers.
RUN --mount=type=bind,source=vendor,target=/tmp/vendor \
    if [ ! -s /opt/suisei-nekozuki/corpus/tricks.db ] && [ -f /tmp/vendor/nekozuki-bundle.tar.zst ]; then \
      mkdir -p /opt/suisei-nekozuki \
      && tar --zstd -xf /tmp/vendor/nekozuki-bundle.tar.zst -C /opt/suisei-nekozuki \
      && chmod -R a+rX /opt/suisei-nekozuki \
      && test -s /opt/suisei-nekozuki/corpus/tricks.db; \
    fi \
    && mkdir -p /opt/suisei-assets \
    && if [ -f /tmp/vendor/vollection-packages-all.tar.zst ]; then \
      cp /tmp/vendor/vollection-packages-all.tar.zst /opt/suisei-assets/vollection.tar.zst \
      && chmod 0644 /opt/suisei-assets/vollection.tar.zst \
      && test -s /opt/suisei-assets/vollection.tar.zst; \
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

# Built-in Subagent Pi Skills and container startup scripts.
COPY skills /opt/suisei-skills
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
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/blind-cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/roundcube-exploit.py \
    && chmod 0755 /opt/suisei-skills/php-exploits/scripts/cosmicsting-cnext-exploit.py \
    && chmod 0755 /opt/suisei-skills/ocr/scripts/preprocess_image.py \
    && chmod 0755 /opt/suisei-skills/java-deserialization/scripts/jndi_ref_probe.py \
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
    && node scripts/tsec-bench-bootstrap.mjs --help > /dev/null \
    && test -f /app/packages/web/dist/index.html

EXPOSE 4317
VOLUME ["/data", "/root/.pi"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SUISEI_PORT || '4317') + '/api/settings').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/suisei-entrypoint.sh"]
CMD ["serve"]
