# Independent operator utility: no application runtime, database driver or SDK.
ARG POSTGRES_MAJOR=18
ARG BUN_VERSION=1.5.0
# Bun trusts roots compiled into its own binary, apart from the OS store. Distrust
# the compromised emSign roots there once, natively on the build machine, for the
# target architecture's Bun (never executed here); every stage that runs or
# ships Bun copies this binary (see docker/distrust-embedded-roots.ts).
FROM oven/bun:${BUN_VERSION} AS bun-target
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS bun
COPY --from=bun-target /usr/local/bin/bun /out/bun
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/bun
FROM postgres:${POSTGRES_MAJOR}-bookworm
ARG TARGETARCH
# restic stores, deduplicates, compresses and encrypts the dumps. Pinned static
# release binary, verified against the published SHA-256 per architecture.
ARG RESTIC_VERSION=0.20.0
ARG RESTIC_SHA256_AMD64=0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7
ARG RESTIC_SHA256_ARM64=1188daded239bccb5952a01d2ad33e77a0d3dc34f9d9fc1e7fdda618d44938ef
# The postgres base image lags behind Debian's security updates between its
# rebuilds, so the build upgrades its packages; an uncached build applies the
# updates Debian has published when it runs, including any new package an
# update needs, and fails if one is still held back. The base's gosu (a Go binary the
# postgres entrypoint uses to drop root) is removed: this image runs its own
# entrypoint as uid 1000 and never switches users.
RUN apt-get update --error-on=any \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --with-new-pkgs --no-install-recommends \
    && { LC_ALL=C apt-get -s upgrade | grep -q ' 0 not upgraded\.$' \
         || { echo "backup image: Debian updates were held back:" >&2; LC_ALL=C apt-get -s upgrade >&2; exit 1; }; } \
    && apt-get install -y --no-install-recommends bzip2 ca-certificates curl rclone util-linux \
    && case "$TARGETARCH" in \
         amd64) sha="$RESTIC_SHA256_AMD64" ;; \
         arm64) sha="$RESTIC_SHA256_ARM64" ;; \
         *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
       esac \
    && curl -fsSL -o /tmp/restic.bz2 \
         "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_${TARGETARCH}.bz2" \
    && echo "$sha  /tmp/restic.bz2" | sha256sum -c - \
    && bunzip2 -c /tmp/restic.bz2 > /usr/local/bin/restic \
    && chmod 0755 /usr/local/bin/restic \
    && rm /tmp/restic.bz2 \
    && apt-get purge -y --auto-remove curl bzip2 \
    && rm -rf /var/lib/apt/lists/* \
    && rm /usr/local/bin/gosu \
    && restic version
COPY --from=bun /out/bun /usr/local/bin/bun
WORKDIR /app
COPY scripts/backup.ts scripts/backup.ts
COPY scripts/backup/config.ts scripts/backup/metrics.ts scripts/backup/process.ts scripts/backup/redact.ts scripts/backup/runner.ts scripts/backup/tables.ts scripts/backup/
RUN install -d -m 0700 -o 1000 -g 1000 /var/lib/opengeni-backup
USER 1000:1000
ENTRYPOINT ["bun", "/app/scripts/backup.ts"]
CMD ["--help"]
