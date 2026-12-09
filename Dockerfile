# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Build Rust core to WebAssembly via wasm-pack
# ==============================================================================
# rust:1-slim tracks latest stable Rust 1.x (>= 1.89 required by zip 9.9 & lopdf 0.47)
FROM rust:1-slim AS wasm-builder
WORKDIR /workspace/rust-core

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add wasm32-unknown-unknown \
    && curl -sSfL https://drager.github.io/wasm-pack/installer/init.sh | sh

# Cache Cargo dependencies before copying Rust sources
COPY rust-core/Cargo.toml rust-core/Cargo.lock ./
RUN mkdir -p src \
    && printf 'pub fn _deps_cache_stub() {}\n' > src/lib.rs \
    && cargo build --release --target wasm32-unknown-unknown --locked \
    && rm -rf src

COPY rust-core/src ./src
COPY rust-core/assets ./assets
RUN touch src/lib.rs \
    && wasm-pack build --target web --release --out-dir /out/wasm

# ==============================================================================
# Stage 2: Typecheck and build Vue 3 + TypeScript + Vite static bundle
# ==============================================================================
FROM node:22-alpine AS web-builder
WORKDIR /workspace/app

COPY app/package.json app/package-lock.json ./
RUN npm ci

COPY app/ ./
COPY --from=wasm-builder /out/wasm ./src/wasm

RUN npm run typecheck && npm run build

# ==============================================================================
# Stage 3: Non-root Nginx runtime serving static SPA + WASM assets on port 8080
# ==============================================================================
FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

COPY docker/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=web-builder /workspace/app/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
