# LocalDoc — Rust/WebAssembly Local Document & Image Toolkit

[![CI](https://github.com/mukrim0804/docstool/actions/workflows/ci.yml/badge.svg)](https://github.com/mukrim0804/docstool/actions/workflows/ci.yml)

LocalDoc is a 100% client-side, offline-ready toolkit for compressing photos to target KB limits, stamping document watermarks, assembling A4/F4 PDFs, managing PDF pages (merge, split, rotate, reorder), and converting between PDF, images, and Word (`.docx`) directly in browser memory. Every file operation executes locally with zero server uploads, keeping sensitive personal documents private on the user's device.

**Live Demo (Zero-Auth):** [https://docs.mukrim.my.id/?lang=en](https://docs.mukrim.my.id/?lang=en)

## Architecture & Technical Highlights

- **Zero-Upload Local Processing:** All image, ZIP, PDF, and `.docx` operations run inside browser memory—no backend server or database is required. IndexedDB stores only user presets, preferences, and anonymous aggregate stats (never file contents or filenames).
- **Rust → WebAssembly Core (`rust-core/`):** Compiled with `wasm-pack` (`-O3` + `wasm-opt`) and executed inside a Web Worker pool so the UI thread stays responsive:
  - Target-KB binary-search JPEG/PNG compression with automatic EXIF/GPS metadata stripping (`image`)
  - Configurable diagonal/positioned text watermarking rendered with an embedded Latin-subset font (`ab_glyph`)
  - Native PDF creation, merging, page reordering, rotation, and per-page splitting (`lopdf`)
  - Layout-preserving PDF → `.docx` assembly (native OOXML tables, tabs, borders, embedded figures) and `.docx` → PDF conversion (`zip`)
  - Pure-JS vs Rust/WASM 5-pass pixel pipeline benchmark kernel
- **Vue 3 + TypeScript (`strict: true`) Frontend (`app/`):** Built with Pinia, Tailwind CSS v4, Vite 6, `pdfjs-dist` (graphics/layout extraction & thumbnails), `mammoth` (`.docx` preview), Canvas compression fallback, and an offline-first PWA service worker with build-time precache injection.
- **Cross-Subdomain Bilingual i18n (EN / ID):** Locale resolution via `?lang=en|id`, shared cookie, and `localStorage`, with compile-time TypeScript key parity between `en.ts` and `id.ts`.
- **Hardened Multi-Stage Docker Image:** Compiles Rust WASM (`rust:1-slim`) → typechecks & builds the Vite bundle (`node:22-alpine`) → serves static files from non-root `nginxinc/nginx-unprivileged:1.27-alpine` on port `8080` with explicit `application/wasm` / `.mjs` MIME types, immutable asset caching, and a `/healthz` endpoint.
- **Automated CI (`.github/workflows/ci.yml`):** Runs `cargo test`, `cargo clippy --all-targets -- -D warnings`, `wasm-pack build`, `vue-tsc --noEmit`, `vite build`, and a full 3-stage Docker build + runtime endpoint smoke test.

## Project Structure

```text
localdoc/
├── rust-core/              # Rust/WASM core (image_ops, watermark, zip_ops, pdf_ops, docx_ops)
│   └── assets/font.ttf     # Embedded Roboto-Bold Latin subset for watermarking
├── app/                    # Vue 3 + TypeScript (strict) + Pinia + Tailwind CSS v4 + Vite 6
│   ├── public/             # .htaccess, manifest.webmanifest, icon.svg, sw.js
│   ├── src/types/          # Shared TypeScript domain interfaces
│   └── src/wasm/           # Generated wasm-pack output (gitignored, built via npm run wasm)
├── docker/nginx/           # Non-root Nginx SPA + WASM MIME configuration
├── Dockerfile              # 3-stage Rust/WASM -> Node/Vite -> non-root Nginx build
├── docker-compose.yml      # Local single-command container setup (port 8080)
└── .github/workflows/ci.yml
```

## Quick Start with Docker

Run the full application locally (no local Rust or Node toolchain required):

```bash
docker compose up --build
```

Then open [http://localhost:8080](http://localhost:8080). Health check endpoint: `http://localhost:8080/healthz`.

Optionally copy `.env.docker.example` to `.env` to override `LOCALDOC_PORT`.

## Local Development & Verification

### Prerequisites
- **Rust** (`rustup` + `cargo` >= 1.89) with `wasm32-unknown-unknown` target
- **`wasm-pack`** (`https://drager.github.io/wasm-pack/installer/init.sh`)
- **Node.js 22+**

### Rust Core Tests & Lints
```bash
cd rust-core
cargo test --locked
cargo clippy --all-targets --locked -- -D warnings
```

### Build WASM + Typecheck + Frontend Dev / Build
```bash
cd app
npm ci
npm run wasm         # Compile rust-core -> app/src/wasm
npm run typecheck    # Strict vue-tsc --noEmit
npm run dev          # Start Vite dev server
npm run build        # Build static production bundle into app/dist/
```

## Static Hosting Deployment (`app/dist/`)

The production output in `app/dist/` is a self-contained static site (including `sw.js` precache manifest and `public/.htaccess` with `application/wasm`, `.mjs`, `.webmanifest`, gzip compression, and SPA rewrite rules) suitable for any static web host or cPanel document root.
