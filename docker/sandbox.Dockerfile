ARG BUN_VERSION=1.5.0
# Node's latest LTS patch release; one pin for every stage that names it.
ARG NODE_VERSION=24.24.0
ARG NPM_VERSION=11.21.3
# Debian's Chromium, from one retained debian-security snapshot: the live
# archive drops a version once Debian updates it.
ARG OPENGENI_CHROMIUM_VERSION=156.0.8078.149-1~deb13u1
ARG OPENGENI_DEBIAN_SECURITY_SNAPSHOT=20261211T003600Z
# Whether a build checks the current state of Debian's archives
# (debian-archives), so a build cache never replays a package step older than
# them: `fetch` or `off`. `off` is for a builder whose daemon cannot reach
# deb.debian.org itself (offline, or a proxy only RUN steps use): its cached
# package steps are then reused until something else they depend on changes.
ARG OPENGENI_ARCHIVE_STATE=fetch
FROM python:3.12-slim AS checkov-runtime

ARG CHECKOV_VERSION=3.2.526
# The venv's own pip comes from the base image's ensurepip; bring it to the
# same release as the agent toolchain's pip (OPENGENI_PYTHON_PACKAGES).
ARG OPENGENI_PIP_VERSION=26.3.1

RUN set -eux; \
    python -m venv /opt/checkov; \
    /opt/checkov/bin/pip install --no-cache-dir "pip==${OPENGENI_PIP_VERSION}"; \
    /opt/checkov/bin/pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"; \
    # Bytecode for the bundled libraries' own test suites, which checkov never imports.
    find /opt/checkov -name '*.pyc' \( -path '*/tests/*' -o -path '*/test/*' \) -delete

FROM scratch AS lightpanda-assets

ADD --checksum=sha256:5713d49d06e8d4948d3358b6ce859ecca8e6f07dc312134d9f54999fb6e66c52 https://github.com/lightpanda-io/browser/releases/download/0.3.5/lightpanda-x86_64-linux /lightpanda-x86_64-linux
ADD --checksum=sha256:8d7b3a1d7b9024beef94e7fc7ce854030ee4d6def5f802b8e0e8824731c3d93a https://github.com/lightpanda-io/browser/releases/download/0.3.5/lightpanda-aarch64-linux /lightpanda-aarch64-linux
ADD --checksum=sha256:a5005b353a1738dd3d239234841cfcc808a7ec9faaebfcede3528f9fab3ae058 https://github.com/lightpanda-io/browser/archive/refs/tags/0.3.5.tar.gz /lightpanda-0.3.5-source.tar.gz
ADD --checksum=sha256:8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef https://raw.githubusercontent.com/lightpanda-io/browser/0.3.5/LICENSE /lightpanda-LICENSE

# Lightpanda straight from its pinned download as one byte-reproducible layer
# (fixed owner, modes and times, copied with --link), so a release that keeps
# the pin keeps the blob and nodes do not pull its 44 MB again.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS lightpanda
ARG TARGETARCH
RUN --mount=type=bind,from=lightpanda-assets,target=/lightpanda-assets \
    set -eux; \
    case "$TARGETARCH" in \
      amd64) lightpanda_native=lightpanda-x86_64-linux ;; \
      arm64) lightpanda_native=lightpanda-aarch64-linux ;; \
      *) echo "unsupported browser controller architecture=${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    install -D -m 0755 "/lightpanda-assets/${lightpanda_native}" /out/usr/local/lib/opengeni/lightpanda; \
    install -D -m 0644 /lightpanda-assets/lightpanda-LICENSE /out/usr/local/share/licenses/lightpanda/LICENSE; \
    install -D -m 0644 /lightpanda-assets/lightpanda-0.3.5-source.tar.gz /out/usr/local/share/source/lightpanda-0.3.5.tar.gz; \
    chown -R 0:0 /out; \
    find /out -type d -exec chmod 0755 {} +; \
    find /out -exec touch -h -d @0 {} +

# The pinned rg builds the agent embeds and appends to every command's PATH,
# with the static musl jq committed under agent/vendor/jq/. Pins equal
# packages/runtime/src/sandbox/shell-tools-manifest.ts (checked by
# scripts/fetch-shell-tools.test.ts); the cache is keyed by checksum.
FROM scratch AS shell-tools-linux
ADD --checksum=sha256:33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz /cache/33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c
ADD --checksum=sha256:800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915 https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-unknown-linux-musl.tar.gz /cache/800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS shell-tools-fetch
WORKDIR /src
COPY scripts/fetch-shell-tools.ts scripts/
COPY packages/runtime/src/sandbox/shell-tools-manifest.ts packages/runtime/src/sandbox/shell-tools-THIRD-PARTY-NOTICES.txt packages/runtime/src/sandbox/
COPY agent/vendor/jq/ agent/vendor/jq/
COPY --from=shell-tools-linux /cache/ /cache/
RUN OPENGENI_SHELL_TOOLS_CACHE=/cache bun scripts/fetch-shell-tools.ts --offline \
    --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl --out /out

FROM --platform=$BUILDPLATFORM tonistiigi/xx:1.9.0@sha256:c64defb9ed5a91eacb37f96ccc3d4cd72521c4bd18d5442905b95e2226b0e707 AS xx
FROM --platform=$BUILDPLATFORM rust:1.82-bookworm AS computer-native-build

COPY --from=xx / /

# Keep the large Rust release build on the native GitHub runner. `xx-cargo`
# selects the requested OCI target and configures clang/lld for its glibc ABI;
# `xx-verify` fails closed if the copied helper is not actually target-native.
RUN apt-get update \
    && apt-get install -y --no-install-recommends clang lld bash-builtins \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src/agent
ARG TARGETPLATFORM
# Multi-Arch:same headers must have identical versions. Security mirrors can
# publish architectures at different times; use bookworm's matching header pair
# in this build-only stage, without changing the runtime image's packages.
RUN set -eux; \
    dpkg --add-architecture "$(xx-info debian-arch)"; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      linux-libc-dev/bookworm "linux-libc-dev:$(xx-info debian-arch)/bookworm"
RUN xx-apt-get install -y --no-install-recommends xx-c-essentials
COPY agent .
COPY --from=shell-tools-fetch /out/ /shell-tools/
# Cache mounts keep the crates.io registry and the per-target build directory
# between builds so an edit under agent/ recompiles only the changed crates.
# Cargo locks its own package cache, so the registry/git mounts are shared and
# parallel target platforms do not serialize; the build directory is per target.
# The verified binary is installed to /out inside the same step, so the image
# layer never depends on the mounts; --locked still pins every dependency.
RUN --mount=type=cache,id=opengeni-sandbox-cargo-registry,target=/usr/local/cargo/registry,sharing=shared \
    --mount=type=cache,id=opengeni-sandbox-cargo-git,target=/usr/local/cargo/git,sharing=shared \
    --mount=type=cache,id=opengeni-sandbox-cargo-target-${TARGETPLATFORM},target=/src/agent/target,sharing=locked \
    set -eux; \
    rust_target="$(xx-cargo --print-target-triple)"; \
    OPENGENI_EMBEDDED_SHELL_TOOLS=/shell-tools xx-cargo build --locked --release --target-dir /src/agent/target -p opengeni-computer-native -p opengeni-agent; \
    mkdir -p /out; \
    install -m 0755 "target/${rust_target}/release/opengeni-computer-native" /out/opengeni-computer-native; \
    xx-verify /out/opengeni-computer-native; \
    install -m 0755 "target/${rust_target}/release/opengeni-agent" /out/opengeni-agent; \
    xx-verify /out/opengeni-agent

# The command supervisor shares the existing native cross-toolchain and target
# ABI verification. It has no runtime beyond libc and never routes user output
# through its authenticated control protocol.
RUN set -eux; \
    xx-clang -std=c11 -O2 -Wall -Wextra -Werror \
      native/command-supervisor/supervisor.c -o /out/opengeni-command-supervisor; \
    xx-verify /out/opengeni-command-supervisor

# Bash 5.2's loadable ABI is compiled against its packaged headers. Both target
# architectures must additionally pass the final-runtime PTY smoke below.
RUN set -eux; \
    xx-clang -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -Wl,-z,noexecstack \
      -I/usr/include/bash -I/usr/include/bash/include -I/usr/include/bash/builtins \
      native/terminal-ready/terminal-ready.c -o /out/opengeni-terminal-ready.so; \
    xx-verify /out/opengeni-terminal-ready.so

# Bun trusts roots compiled into its own binary, apart from the OS store. Distrust
# the compromised emSign roots there once, natively on the build machine, for the
# target architecture's Bun (never executed here); every stage that runs or
# ships Bun copies this binary (see docker/distrust-embedded-roots.ts).
FROM oven/bun:${BUN_VERSION} AS bun-target
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS bun-runtime
COPY --from=bun-target /usr/local/bin/bun /out/bun
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/bun

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS anydoc-runtime-builder

ARG TARGETARCH
WORKDIR /src
COPY docker/anydoc/package.json docker/anydoc/bun.lock ./
RUN --mount=type=cache,id=opengeni-sandbox-bun-anydoc,target=/root/.bun/install/cache,sharing=locked \
    set -eux; \
    case "$TARGETARCH" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "unsupported AnyDoc OCI architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    bun install --frozen-lockfile --production --os=linux --cpu="$node_arch"; \
    runtime=/out/node_modules/@firecrawl; \
    install -d -m 0755 "$runtime"; \
    cp -a node_modules/@firecrawl/anydoc "$runtime/anydoc"; \
    cp -a "node_modules/@firecrawl/anydoc-linux-${node_arch}-gnu" \
      "$runtime/anydoc-linux-${node_arch}-gnu"; \
    test "$(bun -e 'const value=await Bun.file("node_modules/@firecrawl/anydoc/package.json").json();process.stdout.write(value.version)')" = 0.1.8

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS workspace-manifests

WORKDIR /src
# Stage only the lock-resolving manifests first so the frozen install layer is
# reused across source edits; every workspace manifest below is checked against
# the repository workspace list by scripts/release-image-workflow-contract.test.ts.
COPY package.json bun.lock tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/browser-extension/package.json apps/browser-extension/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/site-gateway/package.json apps/site-gateway/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY examples/chat-quickstart/package.json examples/chat-quickstart/package.json
COPY examples/northstar-support/package.json examples/northstar-support/package.json
COPY examples/embedded-product/package.json examples/embedded-product/package.json
COPY examples/site-session-embed/package.json examples/site-session-embed/package.json
COPY examples/tool-server/package.json examples/tool-server/package.json
COPY packages/agent-host/package.json packages/agent-host/package.json
COPY packages/agent-proto/package.json packages/agent-proto/package.json
COPY packages/antigravity-subscription/package.json packages/antigravity-subscription/package.json
COPY packages/artifact-kernel-wasm-document/package.json packages/artifact-kernel-wasm-document/package.json
COPY packages/artifact-kernel-wasm-presentation/package.json packages/artifact-kernel-wasm-presentation/package.json
COPY packages/artifact-kernel-wasm-spreadsheet/package.json packages/artifact-kernel-wasm-spreadsheet/package.json
COPY packages/artifact-tool/package.json packages/artifact-tool/package.json
COPY packages/browserd/package.json packages/browserd/package.json
COPY packages/capabilities/package.json packages/capabilities/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/codemode/package.json packages/codemode/package.json
COPY packages/codex/package.json packages/codex/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/connect/package.json packages/connect/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/deployment/package.json packages/deployment/package.json
COPY packages/desktop/package.json packages/desktop/package.json
COPY packages/documents/package.json packages/documents/package.json
COPY packages/events/package.json packages/events/package.json
COPY packages/github/package.json packages/github/package.json
COPY packages/interaction/package.json packages/interaction/package.json
COPY packages/decisions/package.json packages/decisions/package.json
COPY packages/jev/package.json packages/jev/package.json
COPY packages/network/package.json packages/network/package.json
COPY packages/observability/package.json packages/observability/package.json
COPY packages/ogtool/package.json packages/ogtool/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/react-native/package.json packages/react-native/package.json
COPY packages/react/package.json packages/react/package.json
COPY packages/runtime/package.json packages/runtime/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/subscriptions/package.json packages/subscriptions/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/tool-gateway/package.json packages/tool-gateway/package.json
COPY packages/vaults/package.json packages/vaults/package.json
COPY packages/vaults-bitwarden/package.json packages/vaults-bitwarden/package.json
COPY packages/vaults-keeper/package.json packages/vaults-keeper/package.json
COPY packages/vaults-onepassword/package.json packages/vaults-onepassword/package.json
COPY packages/vaults-protonpass/package.json packages/vaults-protonpass/package.json
COPY packages/xai-subscription/package.json packages/xai-subscription/package.json
COPY patches patches
COPY packages/testing/src/acquisition-diagnostics.ts packages/testing/src/acquisition-diagnostics.ts

FROM workspace-manifests AS browserd-source-build
# The cache mount only holds Bun's download cache; the exact lock-resolved
# node_modules tree still lands in the layer and is byte-identical without it.
# Each stage owns its own cache id so concurrently building stages never share
# one writer.
RUN --mount=type=cache,id=opengeni-sandbox-bun-source,target=/root/.bun/install/cache,sharing=locked \
    bun packages/testing/src/acquisition-diagnostics.ts -- bun install --frozen-lockfile
COPY . .

# Unreleased local work only. Deployed Sites install exact registry versions.
ARG OPENGENI_LOCAL_SITE_PACKAGES=false
RUN if [ "$OPENGENI_LOCAL_SITE_PACKAGES" = true ]; then \
      bun run --cwd packages/react build:css && \
      bun scripts/pack-sandbox-site-packages.ts /out/codemode-runtime/site-packages; \
    fi

# Install the exact lock-resolved Codemode package closure for ordinary Bun
# programs. The CLI and imported module therefore share source, catalog rules,
# and transport behavior without resolving mutable registry versions at runtime.
RUN set -eux; \
    runtime=/out/codemode-runtime; \
    install -d -m 0755 "$runtime/node_modules/@opengeni/connect"; \
    install -m 0644 packages/connect/package.json "$runtime/node_modules/@opengeni/connect/package.json"; \
    cp -a packages/connect/src "$runtime/node_modules/@opengeni/connect/src"; \
    install -d -m 0755 "$runtime/node_modules/@opengeni/codemode" \
                        "$runtime/node_modules/@opengeni/contracts" \
                        "$runtime/node_modules/@opengeni/sdk" \
                        "$runtime/node_modules/@opengeni/tool-gateway" \
                        "$runtime/node_modules/@opengeni/observability" \
                        "$runtime/node_modules/@opentelemetry" \
                        "$runtime/node_modules/@noble"; \
    install -m 0644 packages/codemode/package.json "$runtime/node_modules/@opengeni/codemode/package.json"; \
    cp -a packages/codemode/src "$runtime/node_modules/@opengeni/codemode/src"; \
    install -m 0644 packages/contracts/package.json "$runtime/node_modules/@opengeni/contracts/package.json"; \
    cp -a packages/contracts/src "$runtime/node_modules/@opengeni/contracts/src"; \
    install -m 0644 packages/sdk/package.json "$runtime/node_modules/@opengeni/sdk/package.json"; \
    cp -a packages/sdk/src "$runtime/node_modules/@opengeni/sdk/src"; \
    install -m 0644 packages/tool-gateway/package.json "$runtime/node_modules/@opengeni/tool-gateway/package.json"; \
    cp -a packages/tool-gateway/src "$runtime/node_modules/@opengeni/tool-gateway/src"; \
    install -m 0644 packages/observability/package.json "$runtime/node_modules/@opengeni/observability/package.json"; \
    cp -a packages/observability/src "$runtime/node_modules/@opengeni/observability/src"; \
    cp -aL packages/observability/node_modules/prom-client "$runtime/node_modules/prom-client"; \
    prom_modules="$(dirname "$(readlink -f packages/observability/node_modules/prom-client)")"; \
    cp -aL "$prom_modules/@opentelemetry/api" "$runtime/node_modules/@opentelemetry/api"; \
    cp -aL "$prom_modules/tdigest" "$runtime/node_modules/tdigest"; \
    tdigest_modules="$(dirname "$(readlink -f "$prom_modules/tdigest")")"; \
    cp -aL "$tdigest_modules/bintrees" "$runtime/node_modules/bintrees"; \
    cp -aL packages/tool-gateway/node_modules/ajv "$runtime/node_modules/ajv"; \
    ajv_modules="$(dirname "$(readlink -f packages/tool-gateway/node_modules/ajv)")"; \
    for dependency in fast-deep-equal fast-uri json-schema-traverse require-from-string; do \
      cp -aL "$ajv_modules/$dependency" "$runtime/node_modules/$dependency"; \
    done; \
    cp -aL packages/contracts/node_modules/zod "$runtime/node_modules/zod"; \
    cp -aL packages/contracts/node_modules/yaml "$runtime/node_modules/yaml"; \
    cp -aL packages/contracts/node_modules/@noble/hashes "$runtime/node_modules/@noble/hashes"; \
    cp -aL packages/contracts/node_modules/entities "$runtime/node_modules/entities"; \
    test -f "$runtime/node_modules/@opengeni/codemode/src/index.ts"; \
    test -f "$runtime/node_modules/@opengeni/sdk/src/site.ts"; \
    test -f "$runtime/node_modules/@opengeni/tool-gateway/src/index.ts"

RUN cd packages/ogtool && bun run build

FROM oven/bun:${BUN_VERSION} AS browserd-build
COPY --from=bun-runtime /out/bun /usr/local/bin/bun

WORKDIR /src
COPY --from=browserd-source-build /src /src
COPY --from=browserd-source-build /out/codemode-runtime /out/codemode-runtime

ARG TARGETARCH
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) lightpanda_expected=5713d49d06e8d4948d3358b6ce859ecca8e6f07dc312134d9f54999fb6e66c52 ;; \
      arm64) lightpanda_expected=8d7b3a1d7b9024beef94e7fc7ce854030ee4d6def5f802b8e0e8824731c3d93a ;; \
      *) echo "unsupported browser controller architecture=${arch}" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out; \
    bun build --compile \
      packages/browserd/src/main.ts \
      --outfile /out/opengeni-browserd; \
    chmod 0755 /out/opengeni-browserd; \
    # Lightpanda comes from its own stage; the final image checks every
    # installed file against these sums.
    { \
      printf '%s  %s\n' "$(sha256sum /out/opengeni-browserd | awk '{print $1}')" /usr/local/bin/opengeni-browserd; \
      printf '%s  %s\n' "$lightpanda_expected" /usr/local/lib/opengeni/lightpanda; \
      printf '%s  %s\n' a5005b353a1738dd3d239234841cfcc808a7ec9faaebfcede3528f9fab3ae058 /usr/local/share/source/lightpanda-0.3.5.tar.gz; \
      printf '%s  %s\n' 8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef /usr/local/share/licenses/lightpanda/LICENSE; \
    } > /out/SHA256SUMS

# The compiled controller embeds this stage's (already distrusted) Bun; prove it.
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts --check \
  /opt/opengeni-docker/distrusted-roots.pem /out/opengeni-browserd

COPY --from=computer-native-build /out/opengeni-computer-native /out/opengeni-computer-native
COPY --from=computer-native-build /out/opengeni-command-supervisor /out/opengeni-command-supervisor
COPY --from=computer-native-build /out/opengeni-terminal-ready.so /out/opengeni-terminal-ready.so
COPY --from=computer-native-build /out/opengeni-agent /out/opengeni-agent
RUN printf '%s  %s\n' \
      "$(sha256sum /out/opengeni-terminal-ready.so | awk '{print $1}')" \
      /usr/local/lib/opengeni/opengeni-terminal-ready.so >> /out/SHA256SUMS
RUN printf '%s  %s\n' \
      "$(sha256sum /out/opengeni-command-supervisor | awk '{print $1}')" \
      /usr/local/bin/opengeni-command-supervisor \
      >> /out/SHA256SUMS
RUN printf '%s  %s\n' \
      "$(sha256sum /out/opengeni-computer-native | awk '{print $1}')" \
      /usr/local/lib/opengeni/opengeni-computer-native \
      >> /out/SHA256SUMS
RUN printf '%s  %s\n' \
      "$(sha256sum /out/opengeni-agent | awk '{print $1}')" \
      /usr/local/bin/opengeni-agent \
      >> /out/SHA256SUMS

# Node also trusts roots compiled into its binary (as PEM). Distrust them the same
# way, natively, for the target architecture's Node (never executed here).
FROM node:${NODE_VERSION}-bookworm-slim AS node-target
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS node-runtime
COPY --from=node-target /usr/local/bin/node /out/node
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/node

# npm is its own checksum-pinned registry release, not the one bundled with
# the Node release, so its fixes do not wait for a Node release that bundles
# them. It is plain JavaScript, so one tarball serves every architecture.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS npm-runtime
ARG NPM_VERSION
ADD --checksum=sha256:ee5fc68e724c4bdba38db9d96d9c661d4e736e4be7001ae44d2fbbaa52159514 https://registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz /tmp/npm.tgz
RUN set -eux; \
    mkdir -p /out/npm; \
    tar -xzf /tmp/npm.tgz -C /out/npm --strip-components=1 --no-same-owner; \
    test "$(bun -e 'console.log(require("/out/npm/package.json").version)')" = "${NPM_VERSION}"

# CI passes the verified runtime inputs as this named build context
# (--build-context artifact-runtime-inputs=<dir>), outside the main context,
# so every `COPY . .` layer is the same with or without them and CI can build
# them before the inputs exist. Without it the stage is empty and the inputs
# come from the main context at OPENGENI_ARTIFACT_RUNTIME_BUNDLE, as before.
FROM scratch AS artifact-runtime-inputs

# Resolve the renderer closure on the build machine, never under emulation.
# The verifier in scripts/ also imports contracts directly, outside the filtered
# workspace. Expose its normal root link without installing all root dev tools.
FROM workspace-manifests AS artifact-runtime-deps
ARG TARGETARCH
RUN --mount=type=cache,id=opengeni-sandbox-bun-artifact-runtime-${TARGETARCH},target=/root/.bun/install/cache,sharing=locked \
    set -eux; \
    case "$TARGETARCH" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "unsupported artifact runtime OCI architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    bun packages/testing/src/acquisition-diagnostics.ts -- bun install --frozen-lockfile --production --ignore-scripts \
      --os=linux --cpu="$node_arch" --filter @opengeni/artifact-tool; \
    mkdir -p node_modules/@opengeni; \
    ln -s ../../packages/contracts node_modules/@opengeni/contracts

FROM oven/bun:${BUN_VERSION} AS artifact-runtime-builder
COPY --from=bun-runtime /out/bun /usr/local/bin/bun

ARG TARGETARCH
ARG OPENGENI_ARTIFACT_RUNTIME_BUNDLE=.release/artifact-runtime
ARG OPENGENI_SOURCE_SHA

RUN set -eux; \
    for attempt in 1 2 3; do \
      rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/partial/*; \
      apt-get update \
      && apt-get install -y --no-install-recommends fonts-liberation \
      && break; \
      if [ "$attempt" = "3" ]; then exit 1; fi; \
      sleep $((attempt * 5)); \
    done; \
    rm -rf /var/lib/apt/lists/*; \
    test -f /usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf; \
    test -f /usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf; \
    test -f /usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf; \
    test -f /usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf

ENV OPENGENI_ARTIFACT_RASTER_FONT_FILES="[\"/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf\"]"
ENV OPENGENI_ARTIFACT_RASTER_DEFAULT_FONT_FAMILY="Liberation Sans"

WORKDIR /src
COPY --from=artifact-runtime-deps /src/ ./
COPY . .
COPY --from=node-runtime /out/node /usr/local/bin/node
COPY --from=artifact-runtime-inputs / /src/${OPENGENI_ARTIFACT_RUNTIME_BUNDLE}/
# CI passes true for builds that downloaded the exact inputs, so missing inputs
# fail the build there instead of producing an image without the runtime.
ARG OPENGENI_REQUIRE_ARTIFACT_RUNTIME=false
ARG NODE_VERSION
RUN --network=none \
    set -eux; \
    case "$TARGETARCH" in \
      amd64) expected_target=linux-x64-gnu ;; \
      arm64) expected_target=linux-arm64-gnu ;; \
      *) echo "unsupported artifact runtime OCI architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && input="/src/$OPENGENI_ARTIFACT_RUNTIME_BUNDLE/$TARGETARCH/installation.json" \
    && if [ -f "$input" ]; then \
      test "$(node --version)" = "v${NODE_VERSION}"; \
      bun scripts/verify-artifact-runtime-container-inputs.ts \
        --root "/src/$OPENGENI_ARTIFACT_RUNTIME_BUNDLE" \
        --source-sha "$OPENGENI_SOURCE_SHA" \
        --architecture "$TARGETARCH"; \
      actual_target="$(bun -e 'const value=await Bun.file(process.argv[1]).json();process.stdout.write(typeof value.target==="string"?value.target:"")' "$input")"; \
      test "$actual_target" = "$expected_target"; \
      bun scripts/prepare-artifact-sandbox-runtime.ts \
        --repository-root /src \
        --installation-root "$(dirname "$input")" \
        --output /opt/opengeni/artifact-runtime; \
    else \
      if [ "$OPENGENI_REQUIRE_ARTIFACT_RUNTIME" = "true" ]; then \
        echo "artifact runtime inputs are required but $input is missing" >&2; \
        exit 1; \
      fi; \
      mkdir -p /opt/opengeni/artifact-runtime; \
      touch /opt/opengeni/artifact-runtime/.unavailable; \
    fi

# The current state of Debian's archives. BuildKit fetches these files on
# every build, cached or not; the package plans below bind them, so the plans
# are resolved again whenever an archive publishes. Without the plans, main
# CI's registry cache replayed the steps that apply Debian's updates and
# install the system packages until their text changed, so canary images kept
# packages Debian had already fixed. OPENGENI_ARCHIVE_STATE=off selects a
# variant without the files, which fetches nothing.
FROM scratch AS debian-archives-fetch
ADD https://deb.debian.org/debian/dists/trixie/InRelease /debian/InRelease
ADD https://deb.debian.org/debian/dists/trixie-updates/InRelease /debian-updates/InRelease
ADD https://deb.debian.org/debian-security/dists/trixie-security/InRelease /debian-security/InRelease
COPY docker/apt-update-current.sh /apt-update-current.sh
FROM scratch AS debian-archives-off
COPY docker/apt-update-current.sh /apt-update-current.sh
FROM debian-archives-${OPENGENI_ARCHIVE_STATE} AS debian-archives
FROM scratch AS package-plan-scripts
COPY docker/debian-package-plan.sh /debian-package-plan.sh
COPY docker/check-package-plan.sh /check-package-plan.sh

# The exact Debian versions each system-package step of the image installs or
# upgrades, resolved natively on the build machine for the target architecture
# against the current archives (docker/debian-package-plan.sh). `base` is the
# first apt step: the base image's own packages (it upgrades them all), its
# package list and Chromium from the snapshot; `docker` is the Docker Engine
# step. Each step binds its own list, so the build cache keeps its layer while
# those versions are current and runs it again when Debian publishes a new
# version of any package it installs; an unrelated publish changes nothing.
# Each list names exactly the packages its step installs
# (scripts/sandbox-image-security-refresh.test.ts checks this). The plan runs
# in the same trixie image the box starts from, which has the CA store the
# HTTPS snapshot needs. With OPENGENI_ARCHIVE_STATE=off every list is empty.
FROM python:3.12-slim AS sandbox-target
FROM --platform=$BUILDPLATFORM python:3.12-slim AS sandbox-package-plans-fetch
ARG TARGETARCH
ARG OPENGENI_CHROMIUM_VERSION
ARG OPENGENI_DEBIAN_SECURITY_SNAPSHOT
COPY --from=sandbox-target /etc/apt/ /target/etc/apt/
COPY --from=sandbox-target /var/lib/dpkg/status /target/var/lib/dpkg/status
RUN --mount=type=bind,from=package-plan-scripts,target=/mnt \
  --mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives \
  printf '%s\n' \
    "deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian-security/${OPENGENI_DEBIAN_SECURITY_SNAPSHOT} trixie-security main" \
    > /target/etc/apt/sources.list.d/opengeni-chromium-snapshot.list \
  && installed="$(dpkg-query --admindir=/target/var/lib/dpkg -W -f '${db:Status-Status} ${Package}\n' | awk '$1 == "installed" { print $2 }' | LC_ALL=C sort | tr '\n' ' ')" \
  && test -n "$installed" \
  && sh /mnt/debian-package-plan.sh /target /out "$TARGETARCH" \
    "base=$installed bash bc binutils ca-certificates coreutils curl file gpg git iproute2 jq libatomic1 libstdc++6 netcat-openbsd net-tools openssh-client patch poppler-utils postgresql-client procps fuse3 fonts-liberation rclone ripgrep time unzip util-linux uuid-runtime wget xxd zip xvfb x11vnc xauth x11-utils x11-xserver-utils xterm xkb-data x11-xkb-utils dbus-x11 at-spi2-core xfwm4 fonts-noto-color-emoji fonts-noto-cjk chromium=${OPENGENI_CHROMIUM_VERSION} chromium-common=${OPENGENI_CHROMIUM_VERSION}" \
    "docker=docker.io docker-cli docker-compose docker-buildx"
FROM --platform=$BUILDPLATFORM python:3.12-slim AS sandbox-package-plans-off
RUN mkdir /out && touch /out/base /out/docker
FROM sandbox-package-plans-${OPENGENI_ARCHIVE_STATE} AS sandbox-package-plans

FROM python:3.12-slim

ARG TERRAFORM_VERSION=1.17.3
ARG GLAB_VERSION=1.139.0
ARG AZURE_DEVOPS_EXTENSION_VERSION=1.0.6
ARG UV_VERSION=0.13.14
# certifi 2026.10.19 drops the compromised emSign ECC Root CA - G3. It is newer
# than the shared PyPI cutoff, so it gets a later one; so do the security
# releases of pypdf and pip. pip replaces the base image's own pip.
ARG OPENGENI_PYTHON_PACKAGES="requests==2.34.2 certifi==2026.10.19 pandas==3.0.6 numpy==2.5.3 matplotlib==3.11.2 pytest==9.1.1 psycopg==3.3.6 psycopg-binary==3.3.6 openpyxl==3.1.5 python-docx==1.2.0 python-pptx==1.0.2 reportlab==5.0.1 pypdf==6.21.4 pip==26.3.1"
ARG OPENGENI_PYTHON_EXCLUDE_NEWER=2026-09-25T00:00:00Z
ARG TTYD_VERSION=1.7.7
ARG TARGETARCH
ARG OPENGENI_CHROMIUM_VERSION
ARG OPENGENI_DEBIAN_SECURITY_SNAPSHOT

# Agents' shell loops mint idempotency keys with $(uuidgen); on Debian it comes
# from uuid-runtime, not util-linux, and the build proves it prints a v4 UUID.
# poppler-utils gives PDF text page by page (pdftotext -f N -l N, pdfinfo),
# which AnyDoc's Markdown does not mark.
# The small general tools agents reach for without checking first: GNU time
# (`/usr/bin/time -v`), zip, iproute2 (ss, ip), netcat and net-tools, file,
# binutils (strings, objdump, readelf), xxd, bc and patch. The last build step
# (docker/check-default-commands.sh) proves every default command is present.
# Chromium's Vulkan validation layer is a debugging aid Chromium loads only
# when validation is turned on, which nothing here does; dpkg leaves it out
# (23 MB). WebGL keeps working: headless Chromium renders through the bundled
# SwiftShader, and headed Chromium on Xvfb through Mesa's llvmpipe, which
# stays installed. The exclude file is removed again at the end of this step.
# The base image's own packages (libc, OpenSSL, util-linux, ...) are upgraded
# first to the current Debian security releases, so every rebuild of this
# layer ships the base system's fixes too, not only those of the packages
# installed below. apt-get update succeeds even when an index fails to
# download, so each attempt also requires the freshly fetched trixie-security
# index; the layer is never built, and cached, without those fixes.
# The step binds its package plan (sandbox-package-plans), so the build cache
# keeps this layer only while every version it installs is still current, and
# fails if it installed any package older than planned (a mirror that has not
# caught up yet), so a layer is never cached under a plan it is behind.
RUN --mount=type=bind,from=package-plan-scripts,target=/run/opengeni-package-plan-scripts \
    --mount=type=bind,from=sandbox-package-plans,source=/out/base,target=/run/opengeni-package-plan \
    set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    printf '%s\n' 'path-exclude=/usr/lib/chromium/libVkLayer_khronos_validation.so*' \
      > /etc/dpkg/dpkg.cfg.d/opengeni-no-vulkan-validation; \
    printf '%s\n' \
      "deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian-security/${OPENGENI_DEBIAN_SECURITY_SNAPSHOT} trixie-security main" \
      > /etc/apt/sources.list.d/opengeni-chromium-snapshot.list; \
    packages=" \
        bash \
        bc \
        binutils \
        ca-certificates \
        coreutils \
        curl \
        file \
        gpg \
        git \
        iproute2 \
        jq \
        libatomic1 \
        libstdc++6 \
        netcat-openbsd \
        net-tools \
        openssh-client \
        patch \
        poppler-utils \
        postgresql-client \
        procps \
        fuse3 \
        fonts-liberation \
        rclone \
        ripgrep \
        time \
        unzip \
        util-linux \
        uuid-runtime \
        wget \
        xxd \
        zip \
        xvfb \
        x11vnc \
        xauth \
        x11-utils \
        x11-xserver-utils \
        xterm \
        xkb-data \
        x11-xkb-utils \
        dbus-x11 \
        at-spi2-core \
        xfwm4 \
        fonts-liberation \
        fonts-noto-color-emoji \
        fonts-noto-cjk \
    "; \
    for attempt in 1 2 3; do \
        rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/partial/*; \
        apt-get update \
        && test -n "$(find /var/lib/apt/lists -maxdepth 1 -type f -name 'deb.debian.org_debian-security_dists_trixie-security_main_binary-*_Packages*' -print -quit)" \
        && apt-get upgrade -y --with-new-pkgs \
        && apt-get install -y --download-only --no-install-recommends \
            $packages \
            "chromium=${OPENGENI_CHROMIUM_VERSION}" \
            "chromium-common=${OPENGENI_CHROMIUM_VERSION}" \
        && break; \
        if [ "$attempt" = "3" ]; then exit 1; fi; \
        sleep $((attempt * 5)); \
    done; \
    apt-get install -y --no-install-recommends \
        $packages \
        "chromium=${OPENGENI_CHROMIUM_VERSION}" \
        "chromium-common=${OPENGENI_CHROMIUM_VERSION}"; \
    sh /run/opengeni-package-plan-scripts/check-package-plan.sh --installed /run/opengeni-package-plan; \
    rm -rf /var/lib/apt/lists/*; \
    rm /etc/dpkg/dpkg.cfg.d/opengeni-no-vulkan-validation; \
    test ! -e /usr/lib/chromium/libVkLayer_khronos_validation.so; \
    test ! -e /usr/lib/chromium/libVkLayer_khronos_validation.so.TOC; \
    test -f /usr/lib/chromium/libvk_swiftshader.so; \
    install -d -m 0755 /etc/opengeni; \
    printf '%s\n' /usr/lib/chromium/chromium > /etc/opengeni/browser-engine; \
    test -x /usr/lib/chromium/chromium; \
    psql --version; \
    uuidgen | grep -Eqx '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'; \
    pdftotext -v; \
    pdfinfo -v; \
    dbus-uuidgen --ensure=/var/lib/dbus/machine-id; \
    ln -sf /var/lib/dbus/machine-id /etc/machine-id

# ogtool requires a supported Node runtime. Ordinary typed Codemode programs
# use the exact Bun binary from the already-pinned build image.
# npm and npx are npm's own pinned release (npm-runtime); bunx is Bun started
# under that name, as in the official Bun images. corepack is the one bundled
# with this Node release, as on the desktop image.
COPY --from=node-runtime /out/node /usr/local/bin/node
ARG NODE_VERSION
ARG NPM_VERSION
COPY --from=npm-runtime /out/npm /usr/local/lib/node_modules/npm
COPY --from=node-target /usr/local/lib/node_modules/corepack /usr/local/lib/node_modules/corepack
COPY --from=bun-runtime /out/bun /usr/local/bin/bun
RUN set -eux; \
    test "$(node --version)" = "v${NODE_VERSION}"; \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx; \
    ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack; \
    ln -s bun /usr/local/bin/bunx; \
    test "$(npm --version)" = "${NPM_VERSION}"; \
    npx --version; \
    corepack --version; \
    test "$(bunx --version)" = "$(bun --version)"

# Pinned native document-to-Markdown parser. The lock contains the registry
# integrity for the JS wrapper and every target binding; the builder copies
# only this Debian image's exact GNU binding into the final image.
COPY --from=anydoc-runtime-builder /out /opt/opengeni/anydoc
COPY docker/anydoc/LICENSE /usr/local/share/licenses/anydoc/LICENSE
COPY docker/anydoc/THIRD-PARTY-NOTICES /usr/local/share/opengeni/anydoc-THIRD-PARTY-NOTICES
RUN set -eux; \
    chmod 0755 /opt/opengeni/anydoc/node_modules/@firecrawl/anydoc/cli.js; \
    ln -s /opt/opengeni/anydoc/node_modules/@firecrawl/anydoc/cli.js /usr/local/bin/anydoc; \
    test "$(anydoc --version)" = 0.1.8; \
    printf 'name,value\nalpha,42\n' >/tmp/anydoc-smoke.csv; \
    anydoc /tmp/anydoc-smoke.csv >/tmp/anydoc-smoke.md; \
    grep -q alpha /tmp/anydoc-smoke.md; \
    printf '{\\rtf1\\ansi AnyDoc smoke}' >/tmp/anydoc-smoke.rtf; \
    anydoc /tmp/anydoc-smoke.rtf | grep -q 'AnyDoc smoke'

RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "${arch}" in \
      amd64) terraform_arch="amd64"; expected="c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510" ;; \
      arm64|aarch64) terraform_arch="arm64"; expected="f776c79bfd8ab9c2ddef36a2a2c27b8b44f9cd0ab56f7e6ce1e39e5884a985db" ;; \
      *) echo "unsupported architecture=${arch}" >&2; exit 1 ;; \
    esac; \
    curl --retry 5 --retry-all-errors --retry-delay 2 -fsSLo /tmp/terraform.zip "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_${terraform_arch}.zip"; \
    echo "$expected  /tmp/terraform.zip" | sha256sum -c -; \
    unzip /tmp/terraform.zip -d /usr/local/bin; \
    rm /tmp/terraform.zip; \
    test "$(terraform version -json | jq -r .terraform_version)" = "${TERRAFORM_VERSION}"

RUN set -eux; \
    curl --retry 5 --retry-all-errors --retry-delay 2 -fsSL https://aka.ms/InstallAzureCLIDeb | bash; \
    # The package compiles its bundled Python at all three optimization levels;
    # az runs without -O, so only the plain .pyc is ever read. Test suites'
    # bytecode is never imported either. The plain bytecode stays: without it
    # every fresh box would compile on first use (az version 0.5 s -> 1.8 s).
    find /opt/az -name '*.pyc' \( -name '*.opt-1.pyc' -o -name '*.opt-2.pyc' -o -path '*/tests/*' -o -path '*/test/*' \) -delete; \
    # The bundled Python's static libraries (two 10 MB copies) only link
    # programs that embed it; az runs the shared interpreter.
    find /opt/az -name 'libpython*.a' -delete; \
    az version; \
    # The installer leaves its apt indexes behind (about 21 MB).
    rm -rf /var/lib/apt/lists/*

ENV AZURE_EXTENSION_DIR=/opt/az/extensions
RUN set -eux; \
    install -d -m 0755 "$AZURE_EXTENSION_DIR"; \
    az extension add --name azure-devops --version "$AZURE_DEVOPS_EXTENSION_VERSION"; \
    az repos --help >/dev/null

RUN set -eux; \
    mkdir -p -m 755 /etc/apt/keyrings; \
    wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        | tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null; \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list; \
    for attempt in 1 2 3; do \
        rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/partial/*; \
        apt-get update \
        && apt-get install -y --download-only --no-install-recommends gh \
        && break; \
        if [ "$attempt" = "3" ]; then exit 1; fi; \
        sleep $((attempt * 5)); \
    done; \
    apt-get install -y --no-install-recommends gh; \
    rm -rf /var/lib/apt/lists/*; \
    gh --version

# Docker Engine, with Compose and Buildx, so an agent can run a project's own
# containers (test databases, `docker compose up`) inside its box. The box is
# a microVM on compute, so the engine runs there as on any Linux machine. The
# engine is not started at boot: docker/opengeni-docker, installed ahead of
# the CLI as /usr/local/bin/docker with the source files below, starts it on
# the first docker command that needs it, so boxes that never use it pay only
# disk.
RUN --mount=type=bind,from=package-plan-scripts,target=/run/opengeni-package-plan-scripts \
    --mount=type=bind,from=sandbox-package-plans,source=/out/docker,target=/run/opengeni-package-plan \
    set -eux; \
    packages="docker.io docker-cli docker-compose docker-buildx"; \
    for attempt in 1 2 3; do \
        rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/partial/*; \
        apt-get update \
        && apt-get install -y --download-only --no-install-recommends $packages \
        && break; \
        if [ "$attempt" = "3" ]; then exit 1; fi; \
        sleep $((attempt * 5)); \
    done; \
    apt-get install -y --no-install-recommends $packages; \
    sh /run/opengeni-package-plan-scripts/check-package-plan.sh --installed /run/opengeni-package-plan; \
    rm -rf /var/lib/apt/lists/*; \
    dockerd --version; \
    containerd --version; \
    runc --version; \
    /usr/bin/docker --version; \
    /usr/bin/docker compose version; \
    /usr/bin/docker buildx version

RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "${arch}" in \
      amd64) glab_arch="amd64"; expected="29450bcad663009f2d8ba8cd22ecf0898ab57b78e73ec4761bdf3d957665c0ba" ;; \
      arm64|aarch64) glab_arch="arm64"; expected="6c280a43a65e65ea7fa61a3007dcf80a62815f9dc14b55f03991a33f70324c6e" ;; \
      *) echo "unsupported architecture=${arch}" >&2; exit 1 ;; \
    esac; \
    archive="/tmp/glab_${GLAB_VERSION}_linux_${glab_arch}.tar.gz"; \
    curl --retry 5 --retry-all-errors --retry-delay 2 -fsSL \
      "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${glab_arch}.tar.gz" \
      -o "$archive"; \
    echo "$expected  $archive" | sha256sum -c -; \
    tar -xzf "$archive" -C /tmp bin/glab; \
    install -D -m 0755 /tmp/bin/glab /usr/local/libexec/opengeni/glab; \
    rm -rf "$archive" /tmp/bin; \
    /usr/local/libexec/opengeni/glab --version

# ttyd static binary (REAL PTY-over-websocket; Channel-B terminal on headless boxes).
# Pinned static build from the upstream release; the PTY port (7681) is exposed over
# the SAME Modal raw-TLS tunnel mechanism the desktop image uses. Mirrors the
# desktop.Dockerfile ttyd layer.
RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "${arch}" in amd64) tarch="x86_64" ;; arm64|aarch64) tarch="aarch64" ;; *) echo "unsupported architecture=${arch}" >&2; exit 1 ;; esac; \
    curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.${tarch}" -o /usr/local/bin/ttyd; \
    chmod 0755 /usr/local/bin/ttyd; \
    ttyd --version

# Agent Python toolchain, identical in docker/sandbox.Dockerfile and
# docker/desktop.Dockerfile. A distro Python (the desktop image's Debian 13
# python3) is PEP 668 "externally managed", so a bare `pip install` is refused.
# This is a disposable single-tenant box, so pip and uv may install into the
# system interpreter. Both write under /usr/local, and uv puts the whole
# preinstalled closure there (it ignores Debian's /usr/lib/python3), so a later
# upgrade never has to touch a distro-owned copy. Neither install command passes
# an override flag, which proves the pip.conf and uv.toml settings. The pip and
# uv caches live in /var/cache, outside the snapshotted HOME=/workspace, because
# installed packages under /usr/local are per-box anyway. --exclude-newer freezes
# the transitive closure to what PyPI had published at that instant, so every
# rebuild of either image resolves the same versions. psycopg is pinned together
# with its matching psycopg-binary wheel (exactly what `psycopg[binary]` resolves
# to on CPython), which bundles its own libpq, so Postgres access never depends
# on the distro libpq that postgresql-client pulls in.
# uv verifies TLS against the system's CA store (system-certs) instead of the
# roots built into the uv binary; that store no longer has the distrusted
# emSign ECC Root CA - G3.
# With nothing pinned, uv 0.13 still uses the image's own python3 (the build
# checks that, and that no UV_PYTHON overrides it); only the Python it
# downloads when it needs one changed.
# The office smoke writes and reads back a real DOCX, XLSX, PPTX and PDF, so an
# image that cannot make the files agents are asked for never ships.
RUN --mount=type=bind,source=docker/office-export-smoke.py,target=/tmp/office-export-smoke.py \
    set -eux; \
    printf '[global]\nbreak-system-packages = true\nroot-user-action = ignore\ncache-dir = /var/cache/pip\n' > /etc/pip.conf; \
    install -d -m 0755 /etc/uv; \
    printf 'cache-dir = "/var/cache/uv"\nsystem-certs = true\n\n[pip]\nbreak-system-packages = true\n' > /etc/uv/uv.toml; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "${arch}" in \
      amd64) uv_arch="x86_64"; expected="7102a7a85acbd33cd847451ead0b1e955ce28029e17ddb6bcc2bbc35f8fa2595" ;; \
      arm64|aarch64) uv_arch="aarch64"; expected="491d65a789c851fd4c05d7bcd053086bcfd0c949f4bacf80dff267da2d2b16bc" ;; \
      *) echo "unsupported architecture=${arch}" >&2; exit 1 ;; \
    esac; \
    uv_dir="uv-${uv_arch}-unknown-linux-gnu"; \
    archive="/tmp/${uv_dir}.tar.gz"; \
    curl --retry 5 --retry-all-errors --retry-delay 2 -fsSL \
      "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${uv_dir}.tar.gz" \
      -o "$archive"; \
    echo "$expected  $archive" | sha256sum -c -; \
    tar -xzf "$archive" -C /tmp; \
    install -m 0755 "/tmp/${uv_dir}/uv" "/tmp/${uv_dir}/uvx" /usr/local/bin/; \
    rm -rf "$archive" "/tmp/${uv_dir}"; \
    test "$(uv --version | cut -d' ' -f2)" = "${UV_VERSION}"; \
    test "$(uv cache dir)" = /var/cache/uv; \
    test -z "${UV_PYTHON:-}"; \
    test "$(uv python find)" -ef "$(command -v python3)"; \
    uv pip install --system --no-cache --compile-bytecode --only-binary :all: \
      --exclude-newer "${OPENGENI_PYTHON_EXCLUDE_NEWER}" \
      --exclude-newer-package certifi=2026-10-21T00:00:00Z \
      --exclude-newer-package pypdf=2026-10-29T00:00:00Z \
      --exclude-newer-package pip=2026-12-11T00:00:00Z ${OPENGENI_PYTHON_PACKAGES}; \
    test "$(python3 -m pip cache dir)" = /var/cache/pip; \
    python3 -m pip install --no-cache-dir --no-index --dry-run ${OPENGENI_PYTHON_PACKAGES}; \
    python3 -c 'import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot, numpy, pandas, psycopg, pytest, requests'; \
    python3 /tmp/office-export-smoke.py; \
    python3 -c 'import psycopg; assert psycopg.pq.__impl__ == "binary", psycopg.pq.__impl__'; \
    pytest --version; \
    # Bytecode keeps first imports fast on a fresh box, but the libraries' own
    # test suites (pandas/tests and the like) are never imported.
    find /usr/local/lib -name '*.pyc' \( -path '*/tests/*' -o -path '*/test/*' \) -delete; \
    rm -rf /root/.cache /var/cache/pip /var/cache/uv

# Checkov's large target-native Python closure is independent of the serial
# final-image toolchain. Build it in parallel, then retain the existing final
# executable path and version probe on the identical Python base image.
COPY --from=checkov-runtime /opt/checkov /opt/checkov
RUN set -eux; \
    ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov; \
    checkov --version

# Exact native document/spreadsheet/presentation runtime. Keep this exact-source
# copy after the source-invariant toolchain so remote BuildKit caches can reuse
# Terraform, Checkov, Azure CLI, GitHub CLI, and ttyd across source revisions.
# The builder still pins every byte and runs real DOCX/XLSX/PPTX plus PNG/WebP
# smoke probes before this copy, and the final image still doctors that runtime.
COPY --from=artifact-runtime-builder /opt/opengeni/artifact-runtime /opt/opengeni/artifact-runtime
RUN set -eux; \
    if [ -f /opt/opengeni/artifact-runtime/installation.json ]; then \
      ln -s /opt/opengeni/artifact-runtime/opengeni-artifact-runtime.mjs /usr/local/bin/opengeni-artifact-runtime; \
      OPENGENI_ARTIFACT_RUNTIME_MANIFEST=/opt/opengeni/artifact-runtime/installation.json \
        OPENGENI_ARTIFACT_TOOL_ENTRY=/opt/opengeni/artifact-runtime/skill-facade-entry.mjs \
        opengeni-artifact-runtime doctor --json; \
    else \
      test -f /opt/opengeni/artifact-runtime/.unavailable; \
    fi

# A commit identity for a box nobody configured one for. Commands run as the
# host's uid, which has no passwd entry here, so Git can find neither a name nor
# an email and `git commit` fails. The system level is Git's lowest: `GIT_*`
# variables (OPENGENI_GIT_* or the GitHub App bot), ~/.gitconfig and
# repository config all win over it.
RUN git config --system user.name "Opengeni Agent" \
    && git config --system user.email agent@opengeni.invalid

# Git asking for github.com credentials in a chat that has none says why (the
# repository isn't attached) instead of failing on a prompt nobody can answer.
# A chat with repositories resets this list with its own helper.
COPY --chmod=0755 docker/opengeni-git-credential-missing /usr/local/bin/opengeni-git-credential-missing
RUN git config --system credential.https://github.com.helper /usr/local/bin/opengeni-git-credential-missing \
    && sh -n /usr/local/bin/opengeni-git-credential-missing

ENV HOME=/workspace
ENV OPENGENI_TERMINAL_STREAM_PORT=7681
ENV OPENGENI_ARTIFACT_RASTER_FONT_FILES="[\"/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf\",\"/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf\"]"
ENV OPENGENI_ARTIFACT_RASTER_DEFAULT_FONT_FAMILY="Liberation Sans"
ENV OPENGENI_BROWSERD_PORT=7682
ENV OPENGENI_BROWSERD_LIGHTPANDA_BINARY=/usr/local/lib/opengeni/lightpanda
ENV OPENGENI_BROWSERD_BROWSER_EXECUTABLE=/usr/lib/chromium/chromium
ENV OPENGENI_BROWSERD_COMPUTER_NATIVE_BINARY=/usr/local/lib/opengeni/opengeni-computer-native
ENV OPENGENI_BROWSERD_COMPUTER_ENVIRONMENT_MODE=isolated_linux
# The image ships opengeni-computer-native as its desktop driver and stages no
# CUA runtime, so it selects that driver explicitly: an isolated Linux seat
# otherwise defaults to CUA.
ENV OPENGENI_BROWSERD_COMPUTER_BACKEND=native
# The sandbox VM's network belongs to its browsers already; the per-browser
# network namespace used on people's own machines is not needed here.
ENV OPENGENI_BROWSERD_NETWORK_ISOLATION=off
ENV NODE_PATH=/opt/opengeni/codemode-runtime/node_modules

COPY --link --from=lightpanda /out/ /
COPY --from=browserd-build /out/opengeni-browserd /usr/local/bin/opengeni-browserd
COPY --from=browserd-build /out/opengeni-computer-native /usr/local/lib/opengeni/opengeni-computer-native
COPY --from=browserd-build /out/opengeni-command-supervisor /usr/local/bin/opengeni-command-supervisor
COPY --from=browserd-build /out/opengeni-terminal-ready.so /usr/local/lib/opengeni/opengeni-terminal-ready.so
# The machine agent an Opengeni compute sandbox runs as its guest agent
# (`opengeni-agent run --compute`). It sits beside opengeni-browserd so its
# browser controller finds the sidecar, and the image pins its version.
COPY --from=browserd-build /out/opengeni-agent /usr/local/bin/opengeni-agent
COPY docker/desktop/opengeni-terminal-ready.sh /etc/profile.d/00-opengeni-terminal-ready.sh
COPY agent/native/terminal-ready/tests/test_ready.py /tmp/opengeni-terminal-ready-test.py
RUN python3 /tmp/opengeni-terminal-ready-test.py /usr/local/lib/opengeni/opengeni-terminal-ready.so --installed \
    && rm /tmp/opengeni-terminal-ready-test.py
COPY --from=browserd-build /out/SHA256SUMS /usr/local/share/opengeni/browserd-SHA256SUMS
COPY docker/browserd-THIRD-PARTY-NOTICES /usr/local/share/opengeni/browserd-THIRD-PARTY-NOTICES
COPY --from=browserd-build /out/codemode-runtime /opt/opengeni/codemode-runtime
COPY docker/opengeni-git-askpass /usr/local/bin/opengeni-git-askpass
COPY --chmod=0755 docker/opengeni-docker /usr/local/bin/docker
COPY --chmod=0755 docker/opengeni-glab /usr/local/bin/glab
COPY packages/ogtool/package.json  /opt/opengeni/ogtool/package.json
COPY --from=browserd-build /src/packages/ogtool/dist/bin/ogtool.cjs /opt/opengeni/ogtool/bin/ogtool.cjs
COPY docker/desktop/opengeni-terminal-up.sh   /usr/local/bin/opengeni-terminal-up
COPY docker/desktop/opengeni-terminal-down.sh /usr/local/bin/opengeni-terminal-down
COPY docker/desktop/opengeni-browserd-up.sh     /usr/local/bin/opengeni-browserd-up
COPY docker/desktop/opengeni-browserd-down.sh   /usr/local/bin/opengeni-browserd-down
RUN set -eux; \
    ln -s /opt/opengeni/codemode-runtime/node_modules /node_modules; \
    if [ -d /opt/opengeni/codemode-runtime/site-packages ]; then ln -s /opt/opengeni/codemode-runtime/site-packages /opt/opengeni/site-packages; fi; \
    chmod 0755 /usr/local/bin/opengeni-git-askpass \
               /usr/local/bin/opengeni-terminal-up /usr/local/bin/opengeni-terminal-down \
               /usr/local/bin/opengeni-browserd-up /usr/local/bin/opengeni-browserd-down \
               /usr/local/bin/opengeni-browserd \
               /usr/local/lib/opengeni/opengeni-computer-native \
               /usr/local/bin/opengeni-agent; \
    opengeni-agent --version; \
    chmod 0755 /opt/opengeni/ogtool/bin/ogtool.cjs; \
    ln -s /opt/opengeni/ogtool/bin/ogtool.cjs /usr/local/bin/ogtool; \
    node --check /opt/opengeni/ogtool/bin/ogtool.cjs; \
    test -n "$(ogtool --version)"; \
    bun -e 'const codemode = await import("@opengeni/codemode"); const site = await import("@opengeni/sdk/site"); if (typeof codemode.CodemodeClient !== "function" || typeof codemode.openGeni !== "object" || typeof site.createOpenGeniSiteClient !== "function") process.exit(1)'; \
    bash -n /usr/local/bin/opengeni-terminal-up; \
    bash -n /usr/local/bin/opengeni-terminal-down; \
    bash -n /usr/local/bin/opengeni-browserd-up; \
    bash -n /usr/local/bin/opengeni-browserd-down; \
    chromium --version; \
    sh -n /usr/local/bin/docker; \
    test "$(command -v docker)" = /usr/local/bin/docker; \
    test "$(docker --version)" = "$(/usr/bin/docker --version)"; \
    printf '#!/bin/sh\nexec /usr/local/bin/docker compose "$@"\n' >/usr/local/bin/docker-compose; \
    chmod 0755 /usr/local/bin/docker-compose; \
    test "$(command -v docker-compose)" = /usr/local/bin/docker-compose; \
    sh -n /usr/local/bin/glab; \
    test "$(command -v glab)" = /usr/local/bin/glab; \
    glab --version | grep -q "^glab ${GLAB_VERSION} "; \
    sha256sum -c /usr/local/share/opengeni/browserd-SHA256SUMS

# Last build step: every default command an agent may reach for is present
# and runs (docker/check-default-commands.sh), so a regression fails the build.
RUN --mount=type=bind,source=docker/check-default-commands.sh,target=/opt/opengeni-check/check-default-commands.sh \
    sh /opt/opengeni-check/check-default-commands.sh

EXPOSE 7681
EXPOSE 7682

WORKDIR /workspace
