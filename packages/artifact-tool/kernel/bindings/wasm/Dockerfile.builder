ARG BUN_IMAGE=oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
FROM ${BUN_IMAGE} AS bun

FROM rust:1.97.0-bookworm@sha256:8fa55b2f3ddf97471ab6a767bfa3f37e6bad0986ba823e75fea57e2a2a5c3073

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

RUN rustup target add --toolchain 1.97.0 wasm32-unknown-unknown \
    && rustup run 1.97.0 cargo install --locked wasm-bindgen-cli --version 0.2.127
