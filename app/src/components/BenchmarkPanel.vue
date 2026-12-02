<script setup>
import { ref, onMounted } from 'vue'
import { wasm } from '../lib/wasmClient'
import { db, uid } from '../lib/db'
import { canvasToBlob, loadDrawable, makeCanvas } from '../lib/files'
import { useUi } from '../stores/app'

const ui = useUi()
const running = ref(false)
const iterations = ref(5)
const last = ref(null)
const history = ref([])

onMounted(async () => {
  history.value = (await db.all('benchmark_runs')).sort((a, b) => b.created_at - a.created_at).slice(0, 5)
})

async function makeSample(w = 2000, h = 1500) {
  const c = makeCanvas(w, h)
  const ctx = c.getContext('2d')
  const g = ctx.createLinearGradient(0, 0, w, h)
  g.addColorStop(0, '#0f766e')
  g.addColorStop(0.5, '#14b8a6')
  g.addColorStop(1, '#f59e0b')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
  for (let i = 0; i < 400; i++) {
    ctx.fillStyle = `hsla(${(i * 37) % 360},65%,50%,0.45)`
    ctx.beginPath()
    ctx.arc(Math.random() * w, Math.random() * h, 20 + Math.random() * 120, 0, 7)
    ctx.fill()
  }
  return canvasToBlob(c, 'image/jpeg', 0.95)
}

async function jsCompress(blob, maxDim, q) {
  const d = await loadDrawable(blob)
  try {
    const s = Math.min(1, maxDim / Math.max(d.width, d.height))
    const c = makeCanvas(Math.round(d.width * s), Math.round(d.height * s))
    c.getContext('2d').drawImage(d.source, 0, 0, c.width, c.height)
    return await canvasToBlob(c, 'image/jpeg', q)
  } finally {
    d.close()
  }
}

async function run() {
  running.value = true
  try {
    const sample = await makeSample()
    const n = iterations.value
    await wasm.compress(await sample.arrayBuffer(), { format: 'jpeg', quality: 80, max_dim: 1280 })
    await jsCompress(sample, 1280, 0.8)

    let rust = 0
    for (let i = 0; i < n; i++) {
      const buf = await sample.arrayBuffer()
      const t = performance.now()
      await wasm.compress(buf, { format: 'jpeg', quality: 80, max_dim: 1280 })
      rust += performance.now() - t
    }
    let js = 0
    for (let i = 0; i < n; i++) {
      const t = performance.now()
      await jsCompress(sample, 1280, 0.8)
      js += performance.now() - t
    }
    const res = {
      id: uid(),
      operation: 'compress_resize',
      image_pixels: 2000 * 1500,
      iterations: n,
      rust_wasm_ms: +(rust / n).toFixed(1),
      pure_js_ms: +(js / n).toFixed(1),
      created_at: Date.now(),
    }
    res.speedup_ratio = +(res.pure_js_ms / res.rust_wasm_ms).toFixed(2)
    last.value = res
    await db.put('benchmark_runs', res)
    history.value = [res, ...history.value].slice(0, 5)
  } catch (e) {
    ui.toast('Benchmark gagal: ' + e.message, 'error')
  } finally {
    running.value = false
  }
}
const bar = (v) => Math.min(100, (v / Math.max(last.value.rust_wasm_ms, last.value.pure_js_ms)) * 100) + '%'
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-stone-950/50 backdrop-blur-[1px]" @click.self="ui.benchmarkOpen = false">
    <aside class="h-full w-full max-w-md space-y-4 overflow-y-auto bg-[#F8F7F4] p-5 shadow-xl dark:bg-[#141413]">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">Uji Kecepatan Mesin</h2>
        <button class="btn-ghost" @click="ui.benchmarkOpen = false">Tutup</button>
      </div>
      <p class="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
        Bandingkan kecepatan mesin <b>Rust WebAssembly</b> (berjalan di Web Worker) melawan Canvas API bawaan browser saat mengecilkan gambar 2000×1500 → 1280 px (JPEG Q80). Semuanya diuji lokal di perangkat Anda.
      </p>
      <div class="flex items-center gap-2">
        <label class="text-sm font-medium">Pengulangan</label>
        <select v-model.number="iterations" class="input w-24!"><option :value="3">3×</option><option :value="5">5×</option><option :value="10">10×</option></select>
        <button class="btn-primary ml-auto" :disabled="running" @click="run">{{ running ? 'Menguji…' : 'Mulai Uji' }}</button>
      </div>
      <div v-if="last" class="card space-y-3">
        <div>
          <div class="mb-1 flex justify-between text-xs"><span>Rust WebAssembly</span><b>{{ last.rust_wasm_ms }} ms</b></div>
          <div class="h-3 rounded-full bg-stone-200 dark:bg-stone-800"><div class="h-3 rounded-full bg-teal-600" :style="{ width: bar(last.rust_wasm_ms) }" /></div>
        </div>
        <div>
          <div class="mb-1 flex justify-between text-xs"><span>Canvas Browser (JS)</span><b>{{ last.pure_js_ms }} ms</b></div>
          <div class="h-3 rounded-full bg-stone-200 dark:bg-stone-800"><div class="h-3 rounded-full bg-amber-500" :style="{ width: bar(last.pure_js_ms) }" /></div>
        </div>
        <p class="text-center text-sm">
          Rust {{ last.speedup_ratio >= 1 ? 'lebih cepat' : 'lebih lambat' }}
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
