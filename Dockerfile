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
    && chmod 0755 /tmp/node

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
    && mkdir -p /app/packages/core/node_modules /app/packages/cli/node_modules

FROM debian:bookworm-slim AS runtime
WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    NODE_ENV=production \
    SUISEI_HOME=/data \
    SUISEI_HOST=0.0.0.0 \
    SUISEI_PORT=4317 \
    SUISEI_WEB_ROOT=/app/packages/web/dist \
    SQLITE_TMPDIR=/var/tmp

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      dnsutils \
      file \
      git \
      iputils-ping \
      jq \
      libatomic1 \
      libstdc++6 \
      netcat-openbsd \
      nmap \
      openssh-client \
      openssl \
      procps \
      python3 \
      python3-pip \
      python3-requests \
      python3-venv \
      ripgrep \
      sqlite3 \
      unzip \
      wget \
      xxd \
    && rm -rf /var/lib/apt/lists/*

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

RUN install -d -m 700 /data /root/.pi/agent \
    && node --version \
    && node -e 'import("node:sqlite")' \
    && test -f /app/packages/web/dist/index.html

EXPOSE 4317
VOLUME ["/data", "/root/.pi"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.SUISEI_PORT || '4317') + '/api/settings').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/cli/src/bin.ts"]
CMD ["serve"]
