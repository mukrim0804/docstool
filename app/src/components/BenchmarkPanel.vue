<script setup>
import { ref, onMounted } from 'vue'
import { wasm } from '../lib/wasmClient'
import { db, uid } from '../lib/db'
import { useUi } from '../stores/app'

const ui = useUi()
const running = ref(false)
const iterations = ref(5)
const last = ref(null)
const history = ref([])

const SRC_W = 1600
const SRC_H = 1200
const DST_W = 1000
const DST_H = 750

onMounted(async () => {
  history.value = (await db.all('benchmark_runs')).sort((a, b) => b.created_at - a.created_at).slice(0, 5)
})

function makeSampleRgba(w, h) {
  const buf = new Uint8Array(w * h * 4)
  let seed = 1337
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      const n = (seed >>> 24) & 31
      const i = (y * w + x) * 4
      buf[i] = Math.min(255, ((x * 255) / w) | 0 + n)
      buf[i + 1] = Math.min(255, ((y * 255) / h) | 0 + n)
      buf[i + 2] = Math.min(255, (((x + y) * 255) / (w + h)) | 0 + n)
      buf[i + 3] = 255
    }
  }
  return buf
}

/** 100% identical algorithm to Rust `benchmark_pixel_pipeline` (pure JavaScript, no GPU shortcuts). */
function jsPixelPipeline(rgba, sw, sh, dw, dh) {
  const tmp = new Uint8Array(dw * dh * 4)
  const sxScale = (sw - 1) / (dw - 1)
  const syScale = (sh - 1) / (dh - 1)

  for (let y = 0; y < dh; y++) {
    const fy = y * syScale
    const y0 = fy | 0
    const y1 = y0 + 1 < sh ? y0 + 1 : sh - 1
    const wy = fy - y0
    const iwy = 1 - wy
    const row0 = y0 * sw * 4
    const row1 = y1 * sw * 4
    const drow = y * dw * 4
    for (let x = 0; x < dw; x++) {
      const fx = x * sxScale
      const x0 = fx | 0
      const x1 = x0 + 1 < sw ? x0 + 1 : sw - 1
      const wx = fx - x0
      const iwx = 1 - wx

      const i00 = row0 + x0 * 4
      const i10 = row0 + x1 * 4
      const i01 = row1 + x0 * 4
      const i11 = row1 + x1 * 4
      const w00 = iwx * iwy
      const w10 = wx * iwy
      const w01 = iwx * wy
      const w11 = wx * wy
      const di = drow + x * 4

      tmp[di] = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) | 0
      tmp[di + 1] = (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) | 0
      tmp[di + 2] = (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) | 0
      tmp[di + 3] = 255
    }
  }

  const out = new Uint8Array(dw * dh * 4)
  out.fill(255)
  const tint = [15, 118, 110]
  for (let y = 1; y < dh - 1; y++) {
    const up = (y - 1) * dw * 4
    const mid = y * dw * 4
    const dn = (y + 1) * dw * 4
    for (let x = 1; x < dw - 1; x++) {
      const xi = x * 4
      const i = mid + xi
      const onBand = (x + y) % 48 < 8
      for (let c = 0; c < 3; c++) {
        let v = tmp[i + c] * 5 - (tmp[up + xi + c] + tmp[dn + xi + c] + tmp[i - 4 + c] + tmp[i + 4 + c])
        if (v < 0) v = 0
        else if (v > 255) v = 255
        if (onBand) v = ((v * 70 + tint[c] * 30) / 100) | 0
        out[i + c] = v
      }
    }
  }
  return out
}

async function run() {
  running.value = true
  try {
    const sample = makeSampleRgba(SRC_W, SRC_H)
    const n = iterations.value

    // Warm up JIT & WASM once
    await wasm.benchmarkPixels(sample.slice().buffer, SRC_W, SRC_H, DST_W, DST_H)
    jsPixelPipeline(sample, SRC_W, SRC_H, DST_W, DST_H)

    let rust = 0
    for (let i = 0; i < n; i++) {
      const r = await wasm.benchmarkPixels(sample.slice().buffer, SRC_W, SRC_H, DST_W, DST_H)
      rust += r.ms
    }

    let js = 0
    for (let i = 0; i < n; i++) {
      const t = performance.now()
      jsPixelPipeline(sample, SRC_W, SRC_H, DST_W, DST_H)
      js += performance.now() - t
    }

    const res = {
      id: uid(),
      operation: 'pixel_pipeline',
      image_pixels: SRC_W * SRC_H,
      iterations: n,
      rust_wasm_ms: +(rust / n).toFixed(1),
      pure_js_ms: +(js / n).toFixed(1),
      created_at: Date.now(),
    }
    res.speedup_ratio = +(res.pure_js_ms / Math.max(0.1, res.rust_wasm_ms)).toFixed(2)
    last.value = res
    await db.put('benchmark_runs', res)
    history.value = [res, ...history.value].slice(0, 5)
  } catch (e) {
    ui.toast('Benchmark gagal: ' + e.message, 'error')
  } finally {
    running.value = false
  }
}
const bar = (v) => Math.min(100, (v / Math.max(last.value.rust_wasm_ms, last.value.pure_js_ms, 0.1)) * 100) + '%'
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-stone-950/50 backdrop-blur-[1px]" @click.self="ui.benchmarkOpen = false">
    <aside class="h-full w-full max-w-md space-y-4 overflow-y-auto bg-[#F8F7F4] p-5 shadow-xl dark:bg-[#141413]">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">Uji Kecepatan Mesin</h2>
        <button class="btn-ghost" @click="ui.benchmarkOpen = false">Tutup</button>
      </div>
      <p class="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
        Perbandingan <b>apples-to-apples</b> memakai algoritma pemrosesan piksel yang 100% identik (resize bilinear
        <code>1600×1200 → 1000×750</code> + filter ketajaman 3×3 + alpha watermark) antara <b>Rust WebAssembly</b>
        (Web Worker, <code>-O3</code>) melawan <b>Pure JavaScript</b>.
      </p>
      <div class="flex items-center gap-2">
        <label class="text-sm font-medium">Pengulangan</label>
        <select v-model.number="iterations" class="input w-24!"><option :value="3">3×</option><option :value="5">5×</option><option :value="10">10×</option></select>
        <button class="btn-primary ml-auto" :disabled="running" @click="run">{{ running ? 'Menguji…' : 'Mulai Uji' }}</button>
      </div>
      <div v-if="last" class="card space-y-3">
        <div>
          <div class="mb-1 flex justify-between text-xs"><span>Rust WebAssembly (-O3)</span><b>{{ last.rust_wasm_ms }} ms</b></div>
          <div class="h-3 rounded-full bg-stone-200 dark:bg-stone-800"><div class="h-3 rounded-full bg-teal-600 transition-all" :style="{ width: bar(last.rust_wasm_ms) }" /></div>
        </div>
        <div>
          <div class="mb-1 flex justify-between text-xs"><span>Pure JavaScript</span><b>{{ last.pure_js_ms }} ms</b></div>
          <div class="h-3 rounded-full bg-stone-200 dark:bg-stone-800"><div class="h-3 rounded-full bg-amber-500 transition-all" :style="{ width: bar(last.pure_js_ms) }" /></div>
        </div>
        <p class="text-center text-sm">
          Rust WASM {{ last.speedup_ratio >= 1 ? 'lebih cepat' : 'lebih lambat' }}
          <b>{{ last.speedup_ratio >= 1 ? last.speedup_ratio + '×' : (1 / last.speedup_ratio).toFixed(2) + '×' }}</b> pada perangkat ini
        </p>
      </div>
      <div v-if="history.length">
        <h3 class="mb-1.5 text-xs font-semibold uppercase tracking-wide text-stone-500">Riwayat uji</h3>
        <ul class="space-y-1.5 text-xs">
          <li v-for="h in history" :key="h.id" class="flex justify-between rounded-xl border border-stone-200 bg-white px-3 py-2 dark:border-stone-800 dark:bg-[#1C1B19]">
            <span>{{ new Date(h.created_at).toLocaleTimeString('id-ID') }} · {{ h.iterations }}×</span>
            <span>Rust {{ h.rust_wasm_ms }} ms · JS {{ h.pure_js_ms }} ms</span>
          </li>
        </ul>
      </div>
    </aside>
  </div>
</template>
