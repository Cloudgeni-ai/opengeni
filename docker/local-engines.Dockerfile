# The private service that runs Cursor's and Claude Code's own software for
# connected accounts
# (scripts/local-engines). Bun only installs the packages; Node runs them.
ARG NODE_VERSION=24.24.0
ARG BUN_VERSION=1.5.0
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS packages
ARG TARGETARCH
WORKDIR /app/scripts/local-engines
COPY scripts/local-engines/package.json scripts/local-engines/bun.lock ./
RUN case "$TARGETARCH" in \
      amd64) cpu=x64 ;; \
      arm64) cpu=arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && bun install --frozen-lockfile --production --ignore-scripts --os=linux --cpu="$cpu" \
    && rm -rf node_modules/@anthropic-ai/claude-code-linux-*-musl

FROM node:${NODE_VERSION}-bookworm-slim
RUN apt-get update --error-on=any \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --with-new-pkgs --no-install-recommends \
    && { LC_ALL=C apt-get -s upgrade | grep -q ' 0 not upgraded\.$' \
         || { echo "local engines image: Debian updates were held back:" >&2; LC_ALL=C apt-get -s upgrade >&2; exit 1; }; } \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=packages /app/scripts/local-engines/node_modules scripts/local-engines/node_modules
RUN ln -s /app/scripts/local-engines/node_modules/@anthropic-ai/claude-code-linux-*/claude /usr/local/bin/claude \
    && claude --version
COPY packages/runtime/src/chat-tool-images.ts packages/runtime/src/
COPY scripts/local-engines/package.json scripts/local-engines/bridge.ts scripts/local-engines/claude.ts scripts/local-engines/cursor-login.ts scripts/local-engines/cursor-store.ts scripts/local-engines/cursor.ts scripts/local-engines/mcp.ts scripts/local-engines/messages.ts scripts/local-engines/pool.ts scripts/local-engines/prices.ts scripts/local-engines/protocol.ts scripts/local-engines/start.ts scripts/local-engines/
RUN install -d -m 0700 -o 1000 -g 1000 /data
ENV HOME=/data LOCAL_CHAT_HOST=0.0.0.0 LOCAL_CHAT_PORT=4021 LOCAL_CHAT_ROOT=/data/chats NODE_ENV=production
USER 1000:1000
EXPOSE 4021
ENTRYPOINT ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/local-engines/start.ts"]
