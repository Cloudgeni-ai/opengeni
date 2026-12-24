ARG BUN_VERSION=1.5.0
# The Debian release of the server runtime base. It must match the release the
# oven/bun builder images use (checked in source-base), so native modules built
# or selected there find the same glibc at run time.
ARG DEBIAN_RELEASE=trixie
# Whether the worker image carries the recording speaker models (794 MB,
# about 490 MB compressed). `fetched` leaves them out: a control worker downloads
# the pinned artifact (OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT), checks
# every file's sha256 and keeps it in its cache directory; turn workers never
# use them. `baked` builds them in, preferred over any fetched copy: for
# clusters that can't reach the registry, and the one-line rollback.
ARG OPENGENI_WORKER_SPEAKER_MODELS=fetched
# Whether a build checks the current state of the Debian and Docker archives
# (debian-archives), so a build cache never replays a package step older than
# them: `fetch` or `off`. `off` is for a builder whose daemon cannot reach
# deb.debian.org and download.docker.com itself (offline, or a proxy only RUN
# steps use): its cached package steps are then reused until something else
# they depend on changes.
ARG OPENGENI_ARCHIVE_STATE=fetch
# Share the frozen-install inputs without tying them to a CPU architecture.
FROM scratch AS workspace-manifests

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

# Bun trusts roots compiled into its own binary, apart from the OS store. Distrust
# the compromised emSign roots there once, natively on the build machine, for the
# target architecture's Bun (never executed here); every stage that runs or
# ships Bun copies this binary (see docker/distrust-embedded-roots.ts).
FROM oven/bun:${BUN_VERSION} AS bun-target
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS bun-distrusted
COPY --from=bun-target /usr/local/bin/bun /out/bun
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/bun

# The distrusted Bun as a byte-reproducible layer: fixed owner, mode and
# modification times, copied with --link onto every server image. Identical
# bytes give one blob, so api, worker, web and the sidecars share it, built in
# separate jobs or releases, and nodes pull it again only when Bun changes.
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS bun-layer
COPY --from=bun-distrusted /out/bun /out/usr/local/bin/bun
RUN chown -R 0:0 /out \
  && chmod 0755 /out/usr /out/usr/local /out/usr/local/bin /out/usr/local/bin/bun \
  && find /out -exec touch -h -d @0 {} +

# The runtime base of every published server image: slim Debian plus the
# distrusted Bun, once. The oven/bun images already contain their own Bun, so
# copying ours over it shipped Bun twice (about 50 MB compressed per image).
# This reproduces the oven/bun layout (bun user 1000, bunx, the node fallback,
# its entrypoint and environment) from files assembled on the build machine, so
# no stage built from it, including web, needs a target-architecture step.
# The account files are copied whole over the target base. They come from the
# same Debian release (base-passwd is identical on every architecture), so the
# target loses no user or group.
# These files, with the bun home and the empty /app every server image works
# in, are one byte-reproducible --link layer: the bun account's password-change
# day is the base image's own (useradd reads SOURCE_DATE_EPOCH), and every time
# stamp is the epoch. Layers built on top, like the system packages, then do
# not inherit build-time state from them either (groupadd keeps /etc/group's
# time stamp on its /etc/group- backup).
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS server-runtime-files
COPY --from=bun-target /usr/local/bin/docker-entrypoint.sh /out/usr/local/bin/docker-entrypoint.sh
RUN SOURCE_DATE_EPOCH="$(( $(awk -F: '$1 == "root" { print $3 }' /etc/shadow) * 86400 ))" \
  && export SOURCE_DATE_EPOCH \
  && groupadd bun --gid 1000 \
  && useradd bun --uid 1000 --gid bun --shell /bin/sh --create-home \
  && install -d /out/etc /out/usr/local/bin /out/usr/local/bun-node-fallback-bin \
  && cp -p /etc/passwd /etc/group /etc/shadow /etc/gshadow /out/etc/ \
  && ln -s /usr/local/bin/bun /out/usr/local/bin/bunx \
  && ln -s /usr/local/bin/bun /out/usr/local/bun-node-fallback-bin/node \
  && install -d -m 0755 /out/home /out/app \
  && cp -a /home/bun /out/home/bun \
  && find /out -exec touch -h -d @0 {} +

# The two scripts the package install steps run (the layer normalizer and the
# installed-vs-plan check), alone, so a RUN that binds them keys its cache on
# these files, not the docker/ directory.
FROM scratch AS system-layer-normalizer
COPY docker/normalize-system-layer.sh /normalize-system-layer.sh
COPY docker/check-package-plan.sh /check-package-plan.sh

# The current state of the Debian and Docker archives the server images
# install packages from. BuildKit fetches these files on every build, cached
# or not, and keys each step that binds them on their content, so those steps
# run again whenever an archive publishes. Without them a build cache (main
# CI's registry cache, a developer's builder) replayed the steps that apply
# Debian's updates and install the system packages until something else they
# depend on changed, so canary images kept packages Debian had already fixed.
# The steps fetch their own indexes through docker/apt-update-current.sh,
# which updates until they are no older than these files, so a step is never
# cached under a newer state than the one its apt saw. Docker's archive is its
# own stage, so only the package plans (server-package-plans) need to reach
# it. OPENGENI_ARCHIVE_STATE=off selects variants without the files, which
# fetch nothing.
FROM scratch AS debian-archives-fetch
ARG DEBIAN_RELEASE
ADD https://deb.debian.org/debian/dists/${DEBIAN_RELEASE}/InRelease /debian/InRelease
ADD https://deb.debian.org/debian/dists/${DEBIAN_RELEASE}-updates/InRelease /debian-updates/InRelease
ADD https://deb.debian.org/debian-security/dists/${DEBIAN_RELEASE}-security/InRelease /debian-security/InRelease
COPY docker/apt-update-current.sh /apt-update-current.sh
FROM scratch AS docker-archive
ARG DEBIAN_RELEASE
ADD https://download.docker.com/linux/debian/dists/${DEBIAN_RELEASE}/InRelease /InRelease
ADD --chmod=0644 https://download.docker.com/linux/debian/gpg /docker.asc
FROM scratch AS debian-archives-off
COPY docker/apt-update-current.sh /apt-update-current.sh
FROM debian-archives-${OPENGENI_ARCHIVE_STATE} AS debian-archives

# Debian's published stable and security updates for the slim base image, as
# one byte-reproducible layer. Debian rebuilds its base images only every few
# weeks, so the base packages (libc, OpenSSL, zstd, shadow, ...) lag behind
# its security fixes in between. docker/debian-updates.sh upgrades a copy of
# the target's base natively on the build machine, without a
# target-architecture step, so web and the sidecars still build for every
# architecture without emulation. Every build applies the updates Debian has
# published when it runs, because the step binds debian-archives (unless
# OPENGENI_ARCHIVE_STATE=off); the same package versions give the same layer
# digest. A build the script refuses (an update that would remove a package or
# delete a file) can pass OPENGENI_DEBIAN_UPDATES=skip to ship the base image's
# packages as they are; CI and release builds take it from the repository
# variable of that name.
FROM debian:${DEBIAN_RELEASE}-slim AS debian-target
FROM scratch AS debian-updates-script
COPY docker/debian-updates.sh /debian-updates.sh
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS debian-updates
ARG TARGETARCH
ARG OPENGENI_DEBIAN_UPDATES=apply
COPY --from=debian-target / /target/
RUN --mount=type=bind,from=debian-updates-script,target=/mnt \
  --mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives \
  if [ "$OPENGENI_DEBIAN_UPDATES" = skip ]; then mkdir /out; \
    echo "debian-updates: skipped (OPENGENI_DEBIAN_UPDATES=skip); the image keeps the base image's packages" >&2; \
  else sh /mnt/debian-updates.sh /target /out "$TARGETARCH"; fi

# The updates go first, so the account files below stay the authoritative
# copies.
FROM debian:${DEBIAN_RELEASE}-slim AS server-runtime-base
COPY --link --from=debian-updates /out/ /
COPY --link --from=bun-layer /out/ /
COPY --link --from=server-runtime-files /out/ /
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  BUN_INSTALL_BIN=/usr/local/bin \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun-node-fallback-bin
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

# Bun (like curl and git) also trusts the OS store in /etc/ssl/certs, and the
# oven/bun base images ship a ca-certificates older than Debian's distrust of
# emSign ECC Root CA - G3 and Comodo AAA Services (20250419+deb13u1). Stages
# that install system packages upgrade ca-certificates with them. Stages that
# install none (web runs no target-architecture step at all) start from
# server-runtime-base, which has no /etc/ssl/certs store, and copy this current
# store instead, built natively from the same Debian release (the package is
# architecture-independent), pointing OpenSSL-style lookups at it. The step
# binds debian-archives, so a build cache never keeps an older store, and
# every time stamp is the epoch, so the same certificates give the same bytes.
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS trust-store
RUN --mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives \
  sh /run/opengeni-debian-archives/apt-update-current.sh /var/lib/apt/lists /run/opengeni-debian-archives -- apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && cp -rL /etc/ssl/certs /out-certs \
  && find /out-certs -exec touch -h -d @0 {} +

# The exact versions each server image's system-package step installs,
# resolved natively on the build machine for the target architecture against
# the current archives (docker/debian-package-plan.sh). Each step binds its
# own image's list, so its cached, byte-identical layer is reused while those
# versions are current, and rebuilt when Debian or Docker publishes a new
# version of any package it installs. Every list names exactly the packages
# its step installs, docker-ce-cli included
# (scripts/workload-image-system-packages-contract.test.ts checks this). Docker's
# archive is HTTPS-only, so the step borrows trust-store's current CA store.
# With OPENGENI_ARCHIVE_STATE=off every list is empty.
FROM scratch AS debian-package-plan-script
COPY docker/debian-package-plan.sh /debian-package-plan.sh
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS server-package-plans-fetch
ARG DEBIAN_RELEASE
ARG TARGETARCH
COPY --from=server-runtime-base /etc/apt/ /target/etc/apt/
COPY --from=server-runtime-base /var/lib/dpkg/status /target/var/lib/dpkg/status
RUN --mount=type=bind,from=debian-package-plan-script,target=/mnt \
  --mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives \
  --mount=type=bind,from=docker-archive,target=/run/opengeni-docker-archive \
  --mount=type=bind,from=trust-store,source=/out-certs,target=/run/opengeni-ca-certificates \
  printf 'deb [arch=%s signed-by=/run/opengeni-docker-archive/docker.asc] https://download.docker.com/linux/debian %s stable\n' \
    "$TARGETARCH" "$DEBIAN_RELEASE" >/target/etc/apt/sources.list.d/docker.list \
  && echo 'Acquire::https::CAInfo "/run/opengeni-ca-certificates/ca-certificates.crt";' \
    >/etc/apt/apt.conf.d/opengeni-package-plan-ca \
  && sh /mnt/debian-package-plan.sh /target /out "$TARGETARCH" \
    "worker=ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tini docker-ce-cli" \
    "api=ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client docker-ce-cli" \
    "artifact-materializer=bubblewrap ca-certificates util-linux tini"
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS server-package-plans-off
RUN mkdir /out && touch /out/worker /out/api /out/artifact-materializer
FROM server-package-plans-${OPENGENI_ARCHIVE_STATE} AS server-package-plans

FROM oven/bun:${BUN_VERSION} AS source-base
COPY --from=bun-distrusted /out/bun /usr/local/bin/bun
ARG DEBIAN_RELEASE
RUN . /etc/os-release \
  && test "$VERSION_CODENAME" = "$DEBIAN_RELEASE" \
  || { echo "oven/bun builds on Debian $VERSION_CODENAME but DEBIAN_RELEASE is $DEBIAN_RELEASE" >&2; exit 1; }
WORKDIR /app
COPY --from=workspace-manifests / /app/
# Retry only this dependency-install boundary, never later builds or doctors.
# A private retry cache avoids reusing a failed download/extraction without
# deleting the original cache or changing the frozen dependency selection.
# Each attempt gets 180 seconds. On linux/arm64 this install runs under QEMU and
# has stalled with no output until the image job's time limit, while a normal
# install takes under a minute on either architecture. A stalled attempt is
# stopped and retried like a failed one. Three stalls end this step in about
# 10 minutes, so even docker-build-retry's second build fits the shortest
# (25-minute) image job and it fails instead of being cancelled.
RUN timeout --kill-after=10 180 bun install --frozen-lockfile || { \
      status=$?; \
      for attempt in 1 2; do \
        case "$status" in \
          124) echo "bun install did not finish within 180 seconds; retrying with a fresh cache" >&2 ;; \
          137) echo "bun install was killed (180-second limit or out of memory); retrying with a fresh cache" >&2 ;; \
          *) echo "bun install exited with status $status; retrying with a fresh cache" >&2 ;; \
        esac; \
        sleep "$((attempt * 5))" || exit "$?"; \
        retry_cache="$(mktemp -d)" || exit "$?"; \
        if BUN_INSTALL_CACHE_DIR="$retry_cache" timeout --kill-after=10 180 bun install --frozen-lockfile; then \
          exit 0; \
        else \
          status=$?; \
        fi; \
      done; \
      echo "bun install failed 3 times; last status $status" >&2; \
      exit "$status"; \
    }

# Per-release values come after the dependency install, so a new version
# reuses it and only the source copy and the builds below run again.
ARG OPENGENI_SERVER_VERSION
ENV OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
COPY --chown=bun:bun . .

ENV NODE_ENV=production
USER root
# WORKDIR leaves /app root-owned. Build stages run as bun and assemble their
# runtime closures under /app/.release, which a build context may not contain.
RUN install -d -o bun -g bun -m 0755 /workspace /app/.release
USER bun

# Most workloads share the same network/source-control tools. Keep that stable
# package layer reusable, while workloads with larger target-specific package
# unions inherit source-base directly and install their complete union once.
FROM source-base AS base
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/*
USER bun

# Keep worker before artifact-runtime stages so legacy remote Docker builders
# do not execute unrelated API/materializer prerequisites when targeting it.

# Our own CPU speaker models for meeting recordings (apps/worker/speakers):
# the Rust executable, cross-built natively for the target with xx.
FROM --platform=$BUILDPLATFORM tonistiigi/xx:1.9.0@sha256:c64defb9ed5a91eacb37f96ccc3d4cd72521c4bd18d5442905b95e2226b0e707 AS speakers-xx
FROM --platform=$BUILDPLATFORM rust:1.97.1-trixie AS speakers-build
COPY --from=speakers-xx / /
RUN apt-get update \
  && apt-get install -y --no-install-recommends clang lld \
  && rm -rf /var/lib/apt/lists/*
ARG TARGETPLATFORM
RUN set -eux; \
  xx-apt-get update; \
  xx-apt-get install -y --no-install-recommends xx-c-essentials xx-cxx-essentials; \
  rm -rf /var/lib/apt/lists/*
WORKDIR /src/speakers
COPY apps/worker/speakers/Cargo.toml apps/worker/speakers/Cargo.lock ./
COPY apps/worker/speakers/src ./src
RUN --mount=type=cache,id=opengeni-speakers-cargo-registry,target=/usr/local/cargo/registry,sharing=shared \
    --mount=type=cache,id=opengeni-speakers-target-${TARGETPLATFORM},target=/src/speakers/target,sharing=locked \
    set -eux; \
    rust_target="$(xx-cargo --print-target-triple)"; \
    xx-cargo build --locked --release --target-dir /src/speakers/target; \
    install -D -m 0755 "target/${rust_target}/release/opengeni-speakers" /out/bin/opengeni-speakers; \
    xx-verify /out/bin/opengeni-speakers

# The pinned open models the executable loads. NVIDIA's Nemotron 3 Diarization
# (a Streaming Sortformer for up to eight speakers, OpenMDW-1.1, which asks
# that its license and notices of origin travel with it) tells the speakers of
# one recording apart, as an fp32 ONNX export of one streaming step. 3D-Speaker
# CAM++ "common advanced" (trained on about 200,000 Chinese and English
# speakers, Apache-2.0, as exported by sherpa-onnx) makes the voice vectors that
# recognise people across recordings: on real phone and laptop meetings it
# tells voices apart far better than the VoxCeleb-only models (docs/recordings.md).
# Built only for a `baked` worker (OPENGENI_WORKER_SPEAKER_MODELS); the release
# workflows publish the same pinned bytes as an OCI artifact for `fetched` ones.
FROM --platform=$BUILDPLATFORM rust:1.97.1-trixie AS speaker-models
ARG SORTFORMER_URL=https://huggingface.co/beshkenadze/nemotron-3-diarization-onnx/resolve/1e1e5e2993f9e9558c10a8a72337c769f0ec0516
ADD --checksum=sha256:1490147a4e20033b821013c8a65056a6876e070ce37cbe4edcbddb753f3f3136 ${SORTFORMER_URL}/nemotron3_step.onnx /tmp/sortformer.onnx
ADD --checksum=sha256:f5608e00763a20a191022fbb00a43346db5f1ec06828a97a6f4157f7d02b76c8 ${SORTFORMER_URL}/mel_filterbank.f32 /tmp/sortformer-mel-filterbank.f32
ADD --checksum=sha256:d4417b3c0eabdf7c47032fac2b5b5a7ee83d819a6ddda8fd8eaf74e2b5cc4ac7 ${SORTFORMER_URL}/learnable_sil_emb.f32 /tmp/sortformer-silence.f32
ADD --checksum=sha256:be21b29b1c69af5b4a4e60a6bd7bc933eec374e52be29d1ebb9e6a17a6588491 ${SORTFORMER_URL}/LICENSE /tmp/sortformer-LICENSE
ADD --checksum=sha256:33eb2b08c772f4aed0a4be19208e9778b636691c78b3b8eb8217d4350de6c37f ${SORTFORMER_URL}/README.md /tmp/sortformer-README.md
# Commit-pinned: upstream re-uploaded the GitHub release asset with new bytes.
ADD --checksum=sha256:aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2 https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx /tmp/embedding.onnx
ADD --checksum=sha256:c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4 https://raw.githubusercontent.com/modelscope/3D-Speaker/065629c313eaf1a01c65c640c46d77e61e9607b4/LICENSE /tmp/embedding-LICENSE
# The word aligner: Meta's Omnilingual ASR CTC 300M (Apache-2.0, about 1,600
# languages) as exported to int8 ONNX by sherpa-onnx, 365 MB.
ARG ALIGNMENT_MODEL_URL=https://huggingface.co/csukuangfj/sherpa-onnx-omnilingual-asr-1600-languages-300M-ctc-int8-2025-11-12/resolve/6abf1ece20cd2308bdb7d13cd78ec1c44fa4c094
ADD --checksum=sha256:e7c4e54ee4c4c47829cc6667d5d00ed8ea7bef1dcfeef0fce766f77752a2726c ${ALIGNMENT_MODEL_URL}/model.int8.onnx /tmp/alignment.onnx
ADD --checksum=sha256:a7a044c52cb29cbe8b0dc1953e92cefd4ca16b0ed968177b6beab21f9a7d0b31 ${ALIGNMENT_MODEL_URL}/tokens.txt /tmp/alignment-tokens.txt
ADD --checksum=sha256:a70a523bafbb595c2844104feb313d204904dac91c3d186c05f22a10a71c7a94 ${ALIGNMENT_MODEL_URL}/LICENSE /tmp/alignment-LICENSE
# The models are the same bytes on every architecture and in every release.
# Fixed owner, modes and times make their layer byte-reproducible (the worker
# copies it with --link), so nodes pull its 490 MB once, not every release.
RUN set -eux; \
  models=/out-models/opt/opengeni/speakers/models; \
  install -d -m 0755 "$models"; \
  install -m 0444 /tmp/sortformer.onnx "$models/sortformer.onnx"; \
  install -m 0444 /tmp/sortformer-mel-filterbank.f32 "$models/sortformer-mel-filterbank.f32"; \
  install -m 0444 /tmp/sortformer-silence.f32 "$models/sortformer-silence.f32"; \
  install -m 0444 /tmp/sortformer-LICENSE "$models/sortformer-LICENSE"; \
  install -m 0444 /tmp/sortformer-README.md "$models/sortformer-README.md"; \
  install -m 0444 /tmp/embedding.onnx "$models/embedding.onnx"; \
  install -m 0444 /tmp/embedding-LICENSE "$models/embedding-LICENSE"; \
  install -m 0444 /tmp/alignment.onnx "$models/alignment.onnx"; \
  install -m 0444 /tmp/alignment-tokens.txt "$models/alignment-tokens.txt"; \
  install -m 0444 /tmp/alignment-LICENSE "$models/alignment-LICENSE"; \
  chown -R 0:0 /out-models; \
  find /out-models -type d -exec chmod 0755 {} +; \
  find /out-models -exec touch -h -d @0 {} +

# The control worker's speaker models cache, owned by the worker's user. The
# chart mounts a size-limited volume here so a restarted container keeps it.
FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS speaker-models-cache
RUN install -d -m 0755 /out-models/var/cache/opengeni \
  && install -d -o 1000 -g 1000 -m 0755 /out-models/var/cache/opengeni/speaker-models \
  && find /out-models -exec touch -h -d @0 {} +

# The worker's speaker-models layer for each OPENGENI_WORKER_SPEAKER_MODELS value.
FROM scratch AS worker-speaker-models-fetched
COPY --from=speaker-models-cache /out-models/ /out-models/
FROM scratch AS worker-speaker-models-baked
COPY --from=speaker-models-cache /out-models/ /out-models/
COPY --from=speaker-models /out-models/ /out-models/
FROM worker-speaker-models-${OPENGENI_WORKER_SPEAKER_MODELS} AS worker-speaker-models

# The pinned rg builds the worker delivers to managed sandboxes, with the static
# musl jq committed under agent/vendor/jq/. Pins equal
# packages/runtime/src/sandbox/shell-tools-manifest.ts (checked by
# scripts/fetch-shell-tools.test.ts); the cache is keyed by checksum.
FROM scratch AS shell-tools-linux
ADD --checksum=sha256:33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz /cache/33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c
ADD --checksum=sha256:800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915 https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep-15.2.0-aarch64-unknown-linux-musl.tar.gz /cache/800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915

FROM source-base AS worker-build
COPY --from=shell-tools-linux --chown=bun:bun /cache/ /tmp/shell-tools-cache/
RUN OPENGENI_SHELL_TOOLS_CACHE=/tmp/shell-tools-cache bun scripts/fetch-shell-tools.ts --offline \
    --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl --out /tmp/shell-tools \
  && OPENGENI_SHELL_TOOLS_DIR=/tmp/shell-tools bun scripts/build-runtime-processes.ts worker \
  && bun scripts/assemble-server-runtime.ts worker
USER root
RUN sh docker/split-runtime-packages.sh /app/.release/server-runtime/worker /out/runtime-packages

FROM server-runtime-base AS worker
WORKDIR /app
ENV NODE_ENV=production
# The docker sandbox backend needs the Docker CLI to talk to the mounted host
# daemon socket. Interactive/cancellable commands use the Agents SDK's
# host-side Python PTY bridge, so Python must live in this worker image rather
# than only inside the sandbox. The daemon remains outside this image.
# Control activities parse Documents with LibreOffice and native OCR data;
# turn activities validate video with ffprobe (provided by ffmpeg). Desktop
# recordings execute ffmpeg in the sandbox, not on this worker host.
# tini runs as PID 1 and reaps orphaned descendants: LibreOffice (document
# parsing, PDF export) leaves soffice.bin/gpg/gpgconf to the container's init,
# and Bun as PID 1 never reaps processes it did not start.
# Debian's ffmpeg links SDL and libGL, which pull in Mesa's GPU drivers: the
# Gallium library, LLVM and Z3 (about 200 MB). Those are loaded only through
# GL/GBM driver dlopen, which a headless worker never does, so dpkg leaves
# their files out while the packages stay installed. After the installs, ldd
# proves every library and program under /usr/lib and /usr/bin still resolves
# what it links, except the Mesa driver modules that only GL/GBM dlopen. ldd
# gets /dev/null first so every find batch, even one holding a single file,
# prints a header per file, and the scan must flag libGLX_mesa: that proves it
# ran and the exclude applied. The exclude file is removed at the end so a
# later apt-get install, here or in an image built FROM this one, gets
# complete packages.
# The base packages are already at Debian's current updates (server-runtime-base),
# and apt-get install takes the current build of every package it adds.
# The step binds the worker's package plan (server-package-plans), so the build
# cache keeps this layer only while every version it installs is still current,
# and fails if it installed any package older than planned (a mirror that has
# not caught up yet), so a layer is never cached under a plan it is behind.
# Per-release values (OPENGENI_SERVER_VERSION) are set only after these
# system packages and the speaker models, so a cached build of a new release
# reuses both layers. A build that re-runs apt (an uncached release build, or
# a cache miss) still gives the same layer bytes for the same package
# versions: docker/normalize-system-layer.sh fixes the build-time state
# (time stamps, logs, caches) the install leaves behind. The excludes (GPU
# drivers, and LibreOffice's clip-art gallery and new-presentation templates,
# which only its editor offers and no conversion opens) are written in the same
# RUN, so they leave no layer of their own.
USER root
RUN --mount=type=bind,from=system-layer-normalizer,target=/mnt \
  --mount=type=bind,from=server-package-plans,source=/out/worker,target=/run/opengeni-package-plan \
  started="$(date +%s)" \
  && printf '%s\n' 'path-exclude=/usr/lib/*/libgallium-*.so' 'path-exclude=/usr/lib/*/libLLVM*.so*' 'path-exclude=/usr/lib/*/libz3.so*' \
    'path-exclude=/usr/lib/libreoffice/share/gallery/*' 'path-exclude=/usr/lib/libreoffice/share/template/common/presnt/*' \
    > /etc/dpkg/dpkg.cfg.d/opengeni-unused-files \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tini \
  && install -d -o root -g root -m 0555 /opt/opengeni/tessdata \
  && find /usr/share/tesseract-ocr -name eng.traineddata -exec ln {} /opt/opengeni/tessdata/eng.traineddata \; \
  && chmod 0444 /opt/opengeni/tessdata/eng.traineddata \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends docker-ce-cli \
  && sh /mnt/check-package-plan.sh /run/opengeni-package-plan \
  && /usr/bin/python3 -c 'import pty' \
  && flagged="$(find /usr/lib /usr/bin -type f \( -name '*.so*' -o -perm -u+x \) -exec ldd /dev/null {} + 2>/dev/null | awk '/^[^\t]/ { file = $0; sub(/:$/, "", file) } /not found/ { print file }' | sort -u)" \
  && if ! printf '%s\n' "$flagged" | grep -qE '/libGLX_mesa\.so\.0[.0-9]*$'; then echo "the ldd scan did not flag libGLX_mesa, so it did not run or the driver exclude did not apply" >&2; exit 1; fi \
  && unresolved="$(printf '%s\n' "$flagged" | grep -vE '/(libGLX_mesa\.so\.0[.0-9]*|gbm/dri_gbm\.so|caca/libgl_plugin\.so[.0-9]*)$' || true)" \
  && if [ -n "$unresolved" ]; then echo "unresolved shared libraries in: $unresolved" >&2; exit 1; fi \
  && ffmpeg -hide_banner -version >/dev/null \
  && ffprobe -hide_banner -version >/dev/null \
  && /usr/bin/tini --version >/dev/null \
  && rm /etc/dpkg/dpkg.cfg.d/opengeni-unused-files \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o bun -g bun -m 0755 /workspace \
  && sh /mnt/normalize-system-layer.sh "$started"
ENV OPENAI_AGENTS_PYTHON=/usr/bin/python3 \
  TESSDATA_PREFIX=/opt/opengeni/tessdata
COPY --link --from=worker-speaker-models /out-models/ /
COPY --from=speakers-build --chown=root:root /out/bin/ /opt/opengeni/speakers/bin/
# A complete baked copy wins; without one a control worker fetches into the cache.
ENV OPENGENI_RECORDING_SPEAKERS_BINARY_PATH=/opt/opengeni/speakers/bin/opengeni-speakers \
  OPENGENI_RECORDING_SPEAKER_MODELS_DIR=/opt/opengeni/speakers/models \
  OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR=/var/cache/opengeni/speaker-models \
  OPENGENI_RECORDING_WORD_ALIGNMENT=true
COPY --link --from=worker-build /out/runtime-packages/ /
COPY --from=worker-build --chown=bun:bun /app/.release/server-runtime/worker/ /app/
ARG OPENGENI_SERVER_VERSION
ENV OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
USER bun
# The closure keeps only natives for this image's libc: load them here, on the
# shipped base, so a wrong or missing build fails the image instead of a turn.
# The Temporal worker SDK must load without its workflow compiler (webpack,
# SWC), which the closure leaves out: production runs the prebuilt bundle.
# The workflow VMs and the worker thread's modules load too, so an SDK upgrade that pulls
# the compiler in eagerly fails the image, and the compiler must stay absent.
# The worker's user must be able to fill the speaker models cache.
RUN test -w "$OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR" \
  && bun -e "const r = require('node:module').createRequire('/app/apps/worker/dist/process/index.js'); \
  if (!(await r('sharp')({create:{width:1,height:1,channels:3,background:'white'}}).png().toBuffer()).length) throw new Error('sharp'); \
  new (r('@llamaindex/liteparse').LiteParse)({ocrEnabled:false,numWorkers:1}); \
  if (typeof r('@temporalio/worker').Worker.create !== 'function') throw new Error('temporal worker'); \
  const t = require('node:module').createRequire(r.resolve('@temporalio/worker')); \
  for (const m of ['reusable-vm', 'threaded-vm', 'vm', 'bun', 'patch-activation-callback']) t('./workflow/' + m); \
  for (const m of ['webpack', '@swc/core', 'swc-loader', 'terser', 'source-map-loader', 'memfs', 'unionfs']) { \
    let found = true; try { t.resolve(m); } catch { found = false; } \
    if (found) throw new Error('workflow compiler dependency shipped: ' + m); }"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", "apps/worker/dist/process/index.js"]

FROM base AS northstar-demo-build
RUN bun run --cwd examples/northstar-support build

FROM northstar-demo-build AS northstar-demo
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "run", "--cwd", "examples/northstar-support", "start"]

# Shared exact artifact runtime for every server-side authority that opens the
# native kernel. Release automation must stage one verified bundle per OCI
# architecture at `.release/artifact-runtime/<amd64|arm64>/`. The bundle is
# root-owned/read-only, and both API and materializer image builds fail before
# publication if its complete release/install chain or facade probe is invalid.
FROM source-base AS artifact-runtime-base
ARG TARGETARCH
ARG OPENGENI_ARTIFACT_RUNTIME_BUNDLE=.release/artifact-runtime
USER root
RUN case "$TARGETARCH" in \
      amd64) expected_target=linux-x64-gnu ;; \
      arm64) expected_target=linux-arm64-gnu ;; \
      *) echo "unsupported artifact runtime OCI architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
  && printf '%s' "$expected_target" >/tmp/opengeni-artifact-runtime-target
RUN install -d -o root -g root -m 0555 /app/artifact-runtime
COPY --chown=root:root ${OPENGENI_ARTIFACT_RUNTIME_BUNDLE}/${TARGETARCH}/ /app/artifact-runtime/
RUN expected_target="$(cat /tmp/opengeni-artifact-runtime-target)" \
  && actual_target="$(bun -e 'const value=await Bun.file("/app/artifact-runtime/installation.json").json();process.stdout.write(typeof value.target==="string"?value.target:"")')" \
  && test "$actual_target" = "$expected_target" \
  || { echo "artifact runtime bundle target does not match OCI architecture" >&2; exit 1; }
RUN chmod -R a-w /app/artifact-runtime
ENV OPENGENI_ARTIFACT_RUNTIME_MANIFEST=/app/artifact-runtime/installation.json \
  OPENGENI_ARTIFACT_TOOL_ENTRY=/app/artifact-runtime/skill-facade-entry.mjs
USER bun
RUN bun packages/artifact-tool/src/runtime-cli-entry.ts doctor --json

FROM artifact-runtime-base AS api-build
RUN bun scripts/build-runtime-processes.ts api \
  && bun scripts/assemble-server-runtime.ts api
USER root
RUN sh docker/split-runtime-packages.sh /app/.release/server-runtime/api /out/runtime-packages

FROM server-runtime-base AS api
WORKDIR /app
ENV NODE_ENV=production
# API-owned browser/computer sessions use the Docker sandbox adapter directly,
# including `docker network connect`. Install only the client; the daemon stays
# outside this image and is reached through the mounted host socket.
# Voice normalization/segmentation executes ffmpeg here, without a worker hop.
# Artifact rasterization needs fonts; a bot's emoji avatar for Slack is drawn
# with the colour emoji font. Documents upload parsing is queued to the
# existing control worker, so LibreOffice and OCR data belong only in worker.
# As in the worker image, dpkg leaves out the Mesa GPU driver libraries that
# Debian's ffmpeg pulls in but nothing here loads, with the same ldd check
# and the same removal of the exclude file.
# As in the worker image, OPENGENI_SERVER_VERSION is set after these packages,
# the package layer is byte-reproducible, and it is rebuilt when its package
# plan changes and must not install anything older than that plan.
USER root
RUN --mount=type=bind,from=system-layer-normalizer,target=/mnt \
  --mount=type=bind,from=server-package-plans,source=/out/api,target=/run/opengeni-package-plan \
  started="$(date +%s)" \
  && printf '%s\n' 'path-exclude=/usr/lib/*/libgallium-*.so' 'path-exclude=/usr/lib/*/libLLVM*.so*' 'path-exclude=/usr/lib/*/libz3.so*' \
    > /etc/dpkg/dpkg.cfg.d/opengeni-no-gpu-drivers \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends docker-ce-cli \
  && sh /mnt/check-package-plan.sh /run/opengeni-package-plan \
  && docker --version \
  && flagged="$(find /usr/lib /usr/bin -type f \( -name '*.so*' -o -perm -u+x \) -exec ldd /dev/null {} + 2>/dev/null | awk '/^[^\t]/ { file = $0; sub(/:$/, "", file) } /not found/ { print file }' | sort -u)" \
  && if ! printf '%s\n' "$flagged" | grep -qE '/libGLX_mesa\.so\.0[.0-9]*$'; then echo "the ldd scan did not flag libGLX_mesa, so it did not run or the driver exclude did not apply" >&2; exit 1; fi \
  && unresolved="$(printf '%s\n' "$flagged" | grep -vE '/(libGLX_mesa\.so\.0[.0-9]*|gbm/dri_gbm\.so|caca/libgl_plugin\.so[.0-9]*)$' || true)" \
  && if [ -n "$unresolved" ]; then echo "unresolved shared libraries in: $unresolved" >&2; exit 1; fi \
  && ffmpeg -hide_banner -version >/dev/null \
  && ffprobe -hide_banner -version >/dev/null \
  && rm /etc/dpkg/dpkg.cfg.d/opengeni-no-gpu-drivers \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o bun -g bun -m 0755 /workspace \
  && sh /mnt/normalize-system-layer.sh "$started"
COPY --link --from=api-build /out/runtime-packages/ /
COPY --from=api-build --chown=bun:bun /app/.release/server-runtime/api/ /app/
COPY --from=api-build --chown=root:root /app/artifact-runtime/ /app/artifact-runtime/
# The baked agents and their checksums, which the runtime assembly sets apart
# with fixed modes and timestamps: a bake reused for unchanged agent inputs
# (scripts/bake-agent.sh) ships as this same layer, which registries and nodes
# already hold. Their signatures stay in the closure above.
COPY --link --from=api-build --chown=1000:1000 /app/.release/agent-bake/ /app/
ARG OPENGENI_SERVER_VERSION
ENV OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
USER bun
# The worker image aligns text-only models' words, so meetings may use them.
ENV OPENGENI_ARTIFACT_RUNTIME_MANIFEST=/app/artifact-runtime/installation.json \
  OPENGENI_ARTIFACT_TOOL_ENTRY=/app/artifact-runtime/skill-facade-entry.mjs \
  OPENGENI_RECORDING_WORD_ALIGNMENT=true
RUN bun artifact-runtime-doctor.js doctor --json
# Load the native image library on the shipped base (see the worker image).
RUN bun -e "const r = require('node:module').createRequire('/app/apps/api/dist/process/index.js'); \
  if (!(await r('sharp')({create:{width:1,height:1,channels:3,background:'white'}}).png().toBuffer()).length) throw new Error('sharp');"
# Operator and Job commands (migrations, rotation, retention, catalog imports)
# often run only by hand, so prove here that every bundled command loads on the
# shipped base. Each runs only as the main module, so importing never runs it.
RUN --mount=type=bind,source=scripts/check-image-commands.ts,target=/opt/opengeni-checks/check-image-commands.ts \
  bun /opt/opengeni-checks/check-image-commands.ts /app
# "The agent ships inside the control-plane": the SIGNED opengeni-agent Linux
# musl binaries (+ .sha256/.minisig) are staged into agent/install/baked/ by the
# CI step scripts/bake-agent.sh BEFORE this build, and arrive in the image under
# the process bundle's assets/agent-install directory (binaries and checksums in
# their own layer, see scripts/assemble-server-runtime.ts). The API serves /agent/* (see
# apps/api/src/routes/install.ts), so a fresh machine installs an agent that matches
# THIS control plane exactly. The signing key never enters this build — signing is
# done in the pre-build CI step. When nothing is baked (a plain `docker build`),
# agent/install/baked/ holds only its placeholder and /agent/* 302-redirects to the
# GitHub Release (the public archive + install.sh fallback). No Dockerfile change is
# needed to switch between the two: it is purely whether the baked files are present.
EXPOSE 8000
CMD ["bun", "apps/api/dist/process/index.js"]

# These sidecar bundles have no runtime npm externals. Keep the full frozen
# dependency install and source tree in builders, not in deployed images.
FROM source-base AS artifact-outbox-build
RUN bun scripts/build-runtime-processes.ts artifact-outbox

# Dedicated durable live-hint outbox dispatcher. It has no native artifact
# runtime and authenticates with the narrow dispatcher-only PostgreSQL role.
FROM server-runtime-base AS artifact-outbox-dispatcher
COPY --from=trust-store /out-certs /etc/ssl/opengeni-certs
ENV SSL_CERT_DIR=/etc/ssl/opengeni-certs SSL_CERT_FILE=/etc/ssl/opengeni-certs/ca-certificates.crt
WORKDIR /app
ARG OPENGENI_SERVER_VERSION
ENV NODE_ENV=production OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
ENV OPENGENI_ARTIFACT_OUTBOX_ENABLED=true \
  OPENGENI_ARTIFACT_OUTBOX_DATABASE_ROLE=opengeni_artifact_outbox_dispatcher \
  OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT=9466
COPY --from=artifact-outbox-build --chown=bun:bun /app/apps/worker/dist/process/artifact-outbox/ ./apps/worker/dist/process/artifact-outbox/
USER bun
EXPOSE 9466
CMD ["bun", "apps/worker/dist/process/artifact-outbox/artifact-outbox-entry.js"]

# Build against the same verified native runtime authority as API. Compilation
# of the subprocess stays out of the final image; kernel bytes are never rebuilt.
FROM artifact-runtime-base AS artifact-materializer-build
USER root
RUN install -d -o bun -g bun -m 0755 /opt/opengeni/bin
USER bun
RUN bun build --compile packages/artifact-tool/src/materializer-cli-entry.ts \
  --outfile /opt/opengeni/bin/opengeni-artifact-materializer
# The compiled program embeds this stage's (already distrusted) Bun; prove it.
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts --check /opt/opengeni-docker/distrusted-roots.pem \
  /opt/opengeni/bin/opengeni-artifact-materializer
USER root
RUN chown root:root /opt/opengeni/bin/opengeni-artifact-materializer \
  && chmod 0555 /opt/opengeni/bin/opengeni-artifact-materializer
USER bun
RUN bun scripts/build-runtime-processes.ts artifact-materializer

# The runtime installation includes its own exact file closure. Preserve its
# root-owned/read-only permissions and recheck its native ABI in the slim image.
# tini runs as PID 1 and reaps orphaned descendants: every sandboxed child
# leaves bubblewrap's in-sandbox init to the container's init, and Bun as PID 1
# never reaps processes it did not start. Unreaped, those zombies count against
# the child's process limit until children can no longer start.
FROM server-runtime-base AS artifact-materializer
WORKDIR /app
ENV NODE_ENV=production
USER root
RUN --mount=type=bind,from=system-layer-normalizer,target=/mnt \
  --mount=type=bind,from=server-package-plans,source=/out/artifact-materializer,target=/run/opengeni-package-plan \
  started="$(date +%s)" \
  && apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates util-linux tini \
  && sh /mnt/check-package-plan.sh /run/opengeni-package-plan \
  && /usr/bin/tini --version >/dev/null \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o bun -g bun -m 0755 /workspace \
  && sh /mnt/normalize-system-layer.sh "$started"
ARG OPENGENI_SERVER_VERSION
ENV OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
COPY --from=artifact-materializer-build --chown=root:root /app/artifact-runtime/ ./artifact-runtime/
COPY --from=artifact-materializer-build --chown=root:root /opt/opengeni/bin/opengeni-artifact-materializer /opt/opengeni/bin/opengeni-artifact-materializer
COPY --from=artifact-materializer-build --chown=bun:bun /app/apps/worker/dist/process/artifact-materializer/ ./apps/worker/dist/process/artifact-materializer/
USER bun
ENV OPENGENI_ARTIFACT_RUNTIME_MANIFEST=/app/artifact-runtime/installation.json \
  OPENGENI_ARTIFACT_TOOL_ENTRY=/app/artifact-runtime/skill-facade-entry.mjs
ENV OPENGENI_ARTIFACT_MATERIALIZER_ENABLED=true \
  OPENGENI_ARTIFACT_MATERIALIZER_EXECUTABLE=/opt/opengeni/bin/opengeni-artifact-materializer \
  OPENGENI_ARTIFACT_MATERIALIZER_BWRAP=/usr/bin/bwrap \
  OPENGENI_ARTIFACT_MATERIALIZER_PRLIMIT=/usr/bin/prlimit \
  OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_ROLE=opengeni_artifact_materializer \
  OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT=9465
# Build-time load verifies the complete manifest/file chain and native ABI, and
# starts the codec child 200 times with the launcher's exact prlimit arguments
# and environment, 4 at a time (twice the default concurrency), for the default
# memory budget and the smallest allowed one: a start-up that only fails under
# the production limits fails the build. The build cannot create the namespaces
# bubblewrap needs, and the child's process limit only applies inside its own
# user namespace, so CI repeats the check through the full launcher in the
# built image. Under emulation an address-space limit measures the emulator
# rather than the program, so a cross-built image only checks that the child
# starts.
ARG TARGETARCH
ARG BUILDARCH
RUN if [ "${TARGETARCH:-}" = "${BUILDARCH:-}" ]; then \
    bun apps/worker/dist/process/artifact-materializer/artifact-materializer-startup-check-entry.js --isolation=limits-only --runs=200 --parallelism=4; \
  else \
    /opt/opengeni/bin/opengeni-artifact-materializer --opengeni-materializer-identity-v1 >/dev/null; \
  fi
EXPOSE 9465
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", "apps/worker/dist/process/artifact-materializer/artifact-materializer-entry.js"]

# Browser assets and the Bun server bundle are architecture-independent. Run
# Vite/Rolldown only on the builder CPU: ARM emulation can stall demo bundling.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS web-build
WORKDIR /app
COPY --from=workspace-manifests / /app/
RUN bun install --frozen-lockfile
COPY --chown=bun:bun . .
RUN install -d -o bun -g bun -m 0755 /workspace /app/web-server
ARG OPENGENI_SERVER_VERSION
ARG OPENGENI_DEPLOYMENT_REVISION=dev
ENV NODE_ENV=production \
  OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION \
  VITE_OPENGENI_DEPLOYMENT_REVISION=$OPENGENI_DEPLOYMENT_REVISION
USER bun
RUN bun run --cwd apps/web build \
  && bun scripts/link-identical-files.ts apps/web/dist \
  && bun build apps/web/src/server.ts --target=bun --outfile=/app/web-server/server.ts

# No target-architecture RUN steps or copied native build dependencies.
FROM server-runtime-base AS web
COPY --from=trust-store /out-certs /etc/ssl/opengeni-certs
ENV SSL_CERT_DIR=/etc/ssl/opengeni-certs SSL_CERT_FILE=/etc/ssl/opengeni-certs/ca-certificates.crt
WORKDIR /app
ARG OPENGENI_SERVER_VERSION
ENV NODE_ENV=production OPENGENI_SERVER_VERSION=$OPENGENI_SERVER_VERSION
# No --chown: the build already ran as bun, and a chown would store the files
# the console and the /office/ build share twice instead of as links.
COPY --from=web-build /app/apps/web/dist ./apps/web/dist
COPY --from=web-build --chown=bun:bun /app/apps/web/package.json ./apps/web/package.json
COPY --from=web-build --chown=bun:bun /app/web-server/server.ts ./apps/web/src/server.ts
COPY --from=web-build --chown=bun:bun /workspace /workspace
USER bun
EXPOSE 3000
# Run the server as PID 1 directly, like the API and worker images. A
# `bun run` wrapper as PID 1 crashed with SIGSEGV on every SIGTERM at rollout.
CMD ["bun", "apps/web/src/server.ts"]
