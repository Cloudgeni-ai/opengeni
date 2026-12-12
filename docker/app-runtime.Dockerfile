# Self-hosted app runtime (docs/self-hosted-app-runtime.md): the Sites gateway
# and the app server runner on open-source workerd, supervised by
# apps/site-gateway/runtime/supervisor.ts. One image; APP_RUNTIME_MODE picks
# the role. Hosted Opengeni runs the gateway on Cloudflare and never uses it.
ARG BUN_VERSION=1.4.5

# Bun trusts roots compiled into its own binary, apart from the OS store.
# Distrust the compromised emSign roots there, as the other images do (see
# docker/distrust-embedded-roots.ts); the supervisor makes no TLS calls.
FROM oven/bun:${BUN_VERSION} AS bun-target
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS bun-distrusted
COPY --from=bun-target /usr/local/bin/bun /out/bun
RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \
  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/bun

# The gateway, runner and supervisor bundles, built once on the build machine.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS bundles
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts --filter @opengeni/site-gateway \
  && mkdir -p /out \
  && bun build apps/site-gateway/src/index.ts --target=browser --format=esm --minify-syntax --outfile=/out/gateway.js \
  && bun build apps/site-gateway/src/runner.ts --target=browser --format=esm --minify-syntax --outfile=/out/runner.js \
  && bun build apps/site-gateway/runtime/supervisor.ts --target=bun --outfile=/out/supervisor.js \
  && cp apps/site-gateway/runtime/gateway.capnp apps/site-gateway/runtime/gateway-runner.capnp apps/site-gateway/runtime/runner.capnp /out/

# workerd for the target architecture: the version the gateway's tests run
# (bun.lock, through miniflare), verified against the lockfile's npm
# integrity. apps/site-gateway/test/app-runtime-image.test.ts keeps these
# values in step with bun.lock.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS workerd
ARG TARGETARCH
ARG WORKERD_VERSION=1.20260730.1
ARG WORKERD_SHA512_AMD64=ouyPOSMbiKPeSwUJUvxtMcxGAXs2J4aPE4T5ABIYX5ClcQx5j5bbHTmnqOQEY8sAuLTPjH7dY+iB6UI5ISlwwA==
ARG WORKERD_SHA512_ARM64=YQ+Mi78U3TPdgBPtwq+Sm6rJU+Ihl2y0pjYtuuKkdmUbYzL7oLR6Xqq9wljhasnuCFICssDJaqhMep5WizYoEQ==
RUN set -eu; \
  case "$TARGETARCH" in \
    amd64) package=workerd-linux-64; sha512="$WORKERD_SHA512_AMD64" ;; \
    arm64) package=workerd-linux-arm64; sha512="$WORKERD_SHA512_ARM64" ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  bun -e "const r = await fetch('https://registry.npmjs.org/@cloudflare/$package/-/$package-$WORKERD_VERSION.tgz'); if (!r.ok) throw new Error('download failed: ' + r.status); await Bun.write('/tmp/workerd.tgz', r);"; \
  expected="$(echo "$sha512" | base64 -d | od -An -tx1 -v | tr -d ' \n')"; \
  actual="$(sha512sum /tmp/workerd.tgz | cut -d' ' -f1)"; \
  [ "$expected" = "$actual" ] || { echo "workerd integrity mismatch" >&2; exit 1; }; \
  mkdir -p /tmp/workerd && tar -xzf /tmp/workerd.tgz -C /tmp/workerd; \
  install -D -m 0755 /tmp/workerd/package/bin/workerd /out/workerd

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
COPY --from=bun-distrusted /out/bun /usr/local/bin/bun
COPY --from=workerd /out/workerd /usr/local/bin/workerd
COPY --from=bundles /out/ /opt/opengeni-app-runtime/
USER 65532:65532
EXPOSE 8080 8081 9090
ENTRYPOINT ["/usr/local/bin/bun", "/opt/opengeni-app-runtime/supervisor.js"]
