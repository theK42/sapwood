# The Sapwood server, with the web app, in one image (docs/HOSTING.md).
#
# Node runs the TypeScript source as it is (type stripping), so there's no compile step but
# the Rust core's: its Node binding, which the server holds projects with, and its WebAssembly,
# which the web app is built with. The project lives in one SQLite file, at $SAPWOOD_DB, on a
# volume.
# Litestream comes along, for continuous backups when $SAPWOOD_LITESTREAM_URL is set
# (docker/entrypoint.sh); without it, the server runs on its own.

# The Rust core (docs/rust-core.md): its Node binding, and its WebAssembly for the web app. On
# the oldest Debian the Node image might be, so the binding finds the C library it was built on.
FROM rust:slim-bookworm AS rust
WORKDIR /src
COPY rust ./rust
RUN rustup target add wasm32-unknown-unknown \
 && cd rust \
 && cargo build --release -p sapwood-node \
 && cp target/release/libsapwood_node.so sapwood.node \
 && cargo build --profile web -p sapwood-wasm --target wasm32-unknown-unknown \
 && cp target/wasm32-unknown-unknown/web/sapwood_wasm.wasm sapwood.wasm

FROM node:26-slim AS build
WORKDIR /app
COPY . .
COPY --from=rust /src/rust/sapwood.node rust/sapwood.node
COPY --from=rust /src/rust/sapwood.wasm rust/sapwood.wasm
RUN npm ci --no-audit --no-fund \
 && npm run build:web \
 && npm prune --omit=dev --no-audit --no-fund

# Litestream's release for this platform, checked against the release's own checksums.
FROM debian:bookworm-slim AS litestream
ARG TARGETARCH
ARG LITESTREAM_VERSION=0.5.18
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && case "$TARGETARCH" in \
      amd64) arch=x86_64; sum=d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea ;; \
      arm64) arch=arm64; sum=922a09e6a7ac67f2095571894dc6382e94e1dd4cdd9674883ddf1a8e74ab982d ;; \
      *) echo "No Litestream build for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/litestream.tar.gz "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION}-linux-${arch}.tar.gz" \
 && echo "$sum  /tmp/litestream.tar.gz" | sha256sum -c - \
 && mkdir /tmp/litestream \
 && tar -xzf /tmp/litestream.tar.gz -C /tmp/litestream \
 && install -m 0755 "$(find /tmp/litestream -type f -name litestream)" /usr/local/bin/litestream

FROM node:26-slim
# A stale base image would bring a Node that predates the October 2026 security release
# (26.12.1): it trusts the compromised eMudhra intermediates (CVE-2026-111943) and has the
# Brotli RCE (CVE-2026-111497). Refuse to build on one.
RUN node -e 'const [, m, p] = process.versions.node.split(".").map(Number); if (m < 12 || (m === 12 && p < 1)) { console.error(`Node ${process.version} is older than 26.12.1`); process.exit(1); }'
WORKDIR /app
COPY --from=build /app /app
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
ENV NODE_ENV=production \
    PORT=8080 \
    SAPWOOD_HOST=0.0.0.0 \
    SAPWOOD_DB=/data/sapwood.sqlite
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["sh", "/app/docker/entrypoint.sh"]
