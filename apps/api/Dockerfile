# syntax=docker/dockerfile:1.28.0@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# nwfl-mensa-api image. Stages: builder (compiles TypeScript) -> deps
# (production node_modules) -> typst (the issue renderer, NEWS-RENDER) ->
# production (runtime only).
#
# Base: Node 24 LTS on Debian 13 (trixie) slim, pinned by DIGEST in every stage
# so a retagged upstream image cannot change the runtime under us. Node 24
# matches the fc-shared engines floor (>= 24.15.0) and the CI test runtime.
# The runtime stage is Debian 13 slim itself, the Node image's own base, with
# node copied in from the Node image, execute-only (fix round 4, N4): a chmod
# on top of the Node image copied all 127 MB of node into a layer of its own.
#
# Runtime contract:
#   - non-root, numeric uid/gid 10001, so a pod can enforce runAsNonRoot;
#   - read-only root filesystem: the process writes nothing to disk (logs go
#     to stdout), so `readOnlyRootFilesystem: true` needs no writable mount;
#   - gRPC (h2c) on 50051, plain-HTTP health on 8081;
#   - dumb-init as PID 1 forwards SIGTERM, so the graceful drain runs.
ARG NODE_IMAGE=node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea
ARG DEBIAN_IMAGE=debian:13.7-slim@sha256:f6b08b09a05725f9431502d3b5714f5c4576e82c1a84fa1debe0c24a7e0c3ec4
# NEWS-RENDER R0 (item 25): Typst, built from its release tag, the tag's commit
# checked, with cargo auditable so the binary carries its crate list (syft and
# Grype read it). The Rust image is pinned by digest like the others.
ARG RUST_IMAGE=rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67
ARG TYPST_TAG=v0.15.1
ARG TYPST_COMMIT=9dfd3a08500b7896045f907433cf7b4b02434fad
ARG CARGO_AUDITABLE_VERSION=0.7.8

# ============================================================================
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
# fc-shared is a vendored tarball (vendor/README.md), so no registry token is
# needed at build time. --ignore-scripts: no dependency lifecycle scripts run.
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# Readable and searchable by everyone, folders included, before the runtime
# stage copies it (see there).
RUN npm run build && chmod -R u=rwX,go=rX dist
# The issue template and its fonts (NEWS-RENDER), read by dist/render.
COPY render ./render
RUN chmod -R u=rwX,go=rX render

# ============================================================================
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
# --omit=optional: pdf.js's optional canvas (@napi-rs/canvas, about 71 MB) is only for rendering;
# the gate only reads text. Without it pdf.js prints three "Warning: Cannot ..." lines on its first
# load (src/pdf/gate.ts): expected. It must stay out: it starts a thread pool on first use, and a
# per-copy child may start no thread once its limit is set (src/pdf/no-fork.ts), so with it every
# copy would be refused. @cantoo/pdf-lib: Node loads es/ (and dist/standard-fonts, dist/upng),
# never its CommonJS build, sources or UMD bundles.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force && cd node_modules/@cantoo/pdf-lib && rm -rf cjs src ts3.4 dist/*.js dist/*.map && cd /app && chmod -R u=rwX,go=rX node_modules

# ============================================================================
FROM ${RUST_IMAGE} AS typst
ARG TYPST_TAG
ARG TYPST_COMMIT
ARG CARGO_AUDITABLE_VERSION
# Typst's own release profile (thin LTO, one codegen unit), two rustc jobs:
# CI's runner builds the binary that ships with it. Held to 2 GB, that
# profile runs out of memory on typst-library even with one job (NEWS-RENDER
# R0); a 2 GB, 2 CPU builder passes --build-arg CARGO_BUILD_JOBS=1
# --build-arg CODEGEN_UNITS=16 --build-arg LTO=false (about 10 minutes; same
# crates, same lockfile, another binary) for local checks only.
ARG CARGO_BUILD_JOBS=2
ARG CODEGEN_UNITS=1
ARG LTO=thin
# git for the clone; pkg-config and libssl-dev for Typst's package downloader,
# which links the system OpenSSL (the runtime installs Debian's libssl3t64,
# patched with the base by the apt-get upgrade there).
RUN apt-get update && \
    apt-get install -y --no-install-recommends git pkg-config libssl-dev && \
    rm -rf /var/lib/apt/lists/*
RUN cargo install cargo-auditable --locked --version "${CARGO_AUDITABLE_VERSION}"
RUN git clone --depth 1 --branch "${TYPST_TAG}" https://github.com/typst/typst.git /typst && \
    test "$(git -C /typst rev-parse HEAD)" = "${TYPST_COMMIT}"
WORKDIR /typst
# --no-default-features: no embedded fonts (the option to ignore them is gone
# too; the renderer sets TYPST_IGNORE_EMBEDDED_FONTS for the release binary CI
# tests with) and no `typst watch` server feature. typst-kit still links its
# download and HTTP code (ureq, native-tls, env_proxy, tiny_http) whatever the
# features: the renderer runs it with no network and no CA store (typst.ts).
# Symbols stripped; the crate list is a section of its own and stays.
RUN CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS}" CARGO_PROFILE_RELEASE_STRIP=symbols \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CODEGEN_UNITS}" CARGO_PROFILE_RELEASE_LTO="${LTO}" \
    cargo auditable build --release --locked -p typst-cli --no-default-features

# ============================================================================
FROM ${DEBIAN_IMAGE} AS production

ARG SERVICE_VERSION=0.0.0
# Bump to force the apt layer to rebuild and pick up Debian security fixes.
ARG CACHE_BUST=2026-10-22

LABEL org.opencontainers.image.title="nwfl-mensa-api"
LABEL org.opencontainers.image.description="gRPC API for the NW Florida Mensa website"
LABEL org.opencontainers.image.version="${SERVICE_VERSION}"

# Security patches, dumb-init, the runtime user. Only node comes from the Node
# image: npm, npx, corepack and yarn are build tools, and leaving them out
# keeps their bundled dependencies (and their CVEs) out of the runtime. node
# needs libstdc++6, libgcc-s1 and libc6, all in Debian's slim base, as are
# util-linux's prlimit and choom (src/pdf/no-fork.ts, src/render/typst.ts).
# Typst links libssl3t64. No CA store is installed: Typst's TLS setup fails
# before any connection without one (NEWS-RENDER item 4).
RUN apt-get update && \
    apt-get upgrade -y && \
    apt-get install -y --no-install-recommends dumb-init libssl3t64 && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd -g 10001 nwfl && \
    useradd -u 10001 -g nwfl -M -s /usr/sbin/nologin nwfl

# node, execute-only (0711): a process whose executable it cannot read is
# non-dumpable, so its /proc environ and mem are EACCES even to a process of
# the same uid, such as a PDF check child reading the worker's database login
# (fix round 3, S6; /proc status stays readable). Its mode is set as it is
# copied, so the image holds it once (fix round 4, N4).
COPY --from=deps --chown=root:root --chmod=0711 /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
# Owned by root and read-only to the runtime user. The mode is set, not
# inherited: a checkout made under umask 077 leaves files 0600, which the
# runtime user could not read. The build stages set it with chmod, which gives
# every folder its search bit; a symbolic COPY --chmod did not on GitHub's
# runners (dist/auth came out 644).
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=builder --chown=root:root /app/dist ./dist
COPY --from=builder --chown=root:root /app/render ./render
# The issue renderer (NEWS-RENDER), run only by the render sidecar
# (dist/render/render-sidecar.js).
COPY --from=typst --chown=root:root --chmod=0755 /typst/target/release/typst /usr/local/bin/typst
COPY --chown=root:root --chmod=0644 package.json ./

# The commit this image is built from, and where it lives: fc-infra's pins read
# org.opencontainers.image.revision to bind a digest to its commit. CI passes
# the full commit sha as --build-arg REVISION, and a build without it fails.
# After every RUN, so a new commit rebuilds no layer.
ARG REVISION
LABEL org.opencontainers.image.revision="${REVISION:?pass the full commit sha as --build-arg REVISION}"
LABEL org.opencontainers.image.source="https://github.com/rpgoldberg/nwfl-mensa-site"

ENV NODE_ENV=production \
    GRPC_PORT=50051 \
    HEALTH_PORT=8081 \
    SERVICE_VERSION=${SERVICE_VERSION}

USER 10001:10001
EXPOSE 50051 8081

# Liveness for Docker/Compose. Kubernetes uses its own probes on 8081.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8081)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/main.js"]
