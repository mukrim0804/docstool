# LocalDoc — Rust → WebAssembly Document Suite

Utilitas harian untuk mengolah foto, memberi watermark KTP/dokumen, membuat PDF A4 dari foto, mengelola PDF (Merge/Split/Rotate/Reorder), serta konversi **PDF → Gambar (JPG/PNG)** dan **PDF ↔ Word (`.docx`)** — **100% lokal di browser**, *Zero-Upload Privacy*, siap jalan offline via PWA.

Target deploy: `https://docs.mukrim.my.id` (static hosting cPanel, tanpa PHP/MySQL).

## Struktur Folder
```text
localdoc/
├── rust-core/          # Core engine Rust (image_ops, watermark, zip_ops, pdf_ops)
│   └── assets/font.ttf # Roboto-Bold subset Latin (14.6 KB) untuk watermark
└── app/                # Frontend Vue 3 + Pinia + Tailwind CSS v4 + Vite
    ├── public/         # .htaccess, manifest.webmanifest, icon.svg, sw.js
    ├── src/wasm/       # Output build wasm-pack (JS glue + .wasm)
    └── dist/           # Hasil build produksi statis siap upload ke cPanel
```

## Prasyarat Lokal
- **Rust** (`rustup` + `cargo`) dengan target `wasm32-unknown-unknown`
- **`wasm-pack`** (`npm install -g wasm-pack`)
- **Node.js 20+**

## Perintah Pengembangan & Build

### 1. Uji Unit Rust (`cargo test`)
```powershell
cd rust-core
cargo test --release
```

### 2. Kompilasi Rust ke WebAssembly
```powershell
cd app
npm run wasm
```

### 3. Jalankan Dev Server Frontend
```powershell
cd app
npm install
npm run dev
```

### 4. Build Produksi (`dist/`)
```powershell
cd app
npm run build
```
Build otomatis menyuntikkan daftar precache semua aset (`index.html`, JS, CSS, `.wasm`, worker, dan `pdf.worker.min.mjs`) ke `dist/sw.js` agar aplikasi berfungsi penuh saat offline.

## Deploy ke cPanel (`docs.mukrim.my.id`)
1. Buat subdomain `docs.mukrim.my.id` di cPanel.
2. Upload seluruh isi folder `app/dist/` (termasuk file tersembunyi `.htaccess`) ke document root subdomain tersebut.
3. Pastikan file `.htaccess` ikut ter-upload — di dalamnya sudah terdapat:
   - `AddType application/wasm .wasm`
   - `AddType application/javascript .mjs` (wajib untuk PDF.js worker)
   - `AddType application/manifest+json .webmanifest`
   - Kompresi gzip (`mod_deflate`), cache aset statis, dan SPA fallback.
4. Buka `https://docs.mukrim.my.id`, cek DevTools → tab **Network** untuk memverifikasi `0 B` data file dikirim keluar.
