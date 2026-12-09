<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { wasm } from '../lib/wasmClient'
import { db, uid } from '../lib/db'
import { errorMessage } from '../lib/files'
import { useUi } from '../stores/app'
import { useI18n } from '../i18n'
import type { BenchmarkEntry } from '../types/localdoc'

const { locale, t } = useI18n()
const ui = useUi()
const running = ref<boolean>(false)
const iterations = ref<number>(5)
const last = ref<BenchmarkEntry | null>(null)
const history = ref<BenchmarkEntry[]>([])

const SRC_W = 1600
const SRC_H = 1200
const DST_W = 1000
const DST_H = 750

onMounted(async () => {
  history.value = (await db.all('benchmark_runs')).sort((a, b) => b.created_at - a.created_at).slice(0, 5)
})

function makeSampleRgba(w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 4)
  let seed = 1337
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      const n = (seed >>> 24) & 31
      const i = (y * w + x) * 4
      buf[i] = Math.min(255, (((x * 255) / w) | 0) + n)
      buf[i + 1] = Math.min(255, (((y * 255) / h) | 0) + n)
      buf[i + 2] = Math.min(255, ((((x + y) * 255) / (w + h)) | 0) + n)
      buf[i + 3] = 255
    }
  }
  return buf
}

/** 100% identical algorithm to Rust `benchmark_pixel_pipeline` (pure JavaScript). */
function jsPixelPipeline(rgba: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const bufA = new Uint8Array(dw * dh * 4)
  bufA.fill(255)
  const xStep = Math.floor(((sw - 1) * 65536) / (dw - 1))
  const yStep = Math.floor(((sh - 1) * 65536) / (dh - 1))

  const xIdx = new Int32Array(dw)
  const xFrac = new Int32Array(dw)
  for (let x = 0; x < dw; x++) {
    const fx = x * xStep
    xIdx[x] = (fx >>> 16) * 4
    xFrac[x] = (fx & 0xffff) >>> 8
  }

  const maxO = (sw - 1) * 4
  for (let y = 0; y < dh; y++) {
    const fy = y * yStep
    const y0 = fy >>> 16
    const y1 = y0 + 1 < sh ? y0 + 1 : sh - 1
    const wy = (fy & 0xffff) >>> 8
    const iwy = 256 - wy
    const r0 = y0 * sw * 4
    const r1 = y1 * sw * 4
    const dr = y * dw * 4
    for (let x = 0; x < dw; x++) {
      const o0 = xIdx[x]
      const o1 = o0 + 4 < maxO ? o0 + 4 : maxO
      const wx = xFrac[x]
      const iwx = 256 - wx
      const w00 = iwx * iwy
      const w10 = wx * iwy
      const w01 = iwx * wy
      const w11 = wx * wy
      const di = dr + x * 4
      for (let c = 0; c < 3; c++) {
        bufA[di + c] =
          (rgba[r0 + o0 + c] * w00 +
            rgba[r0 + o1 + c] * w10 +
            rgba[r1 + o0 + c] * w01 +
            rgba[r1 + o1 + c] * w11) >>>
          16
      }
    }
  }

  const stride = dw * 4
  const blur = new Uint8Array(bufA)
  const tmp = new Uint8Array(dw * dh * 4)
  tmp.fill(255)

  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < dh; y++) {
      const row = y * stride
      tmp.set(blur.subarray(row, row + 8), row)
      tmp.set(blur.subarray(row + (dw - 2) * 4, row + stride), row + (dw - 2) * 4)
      for (let x = 2; x < dw - 2; x++) {
        const o = row + x * 4
        for (let c = 0; c < 3; c++) {
          tmp[o + c] =
            (blur[o - 8 + c] + blur[o - 4 + c] * 4 + blur[o + c] * 6 + blur[o + 4 + c] * 4 + blur[o + 8 + c]) >>> 4
        }
      }
    }
    blur.set(tmp.subarray(0, stride * 2), 0)
    blur.set(tmp.subarray((dh - 2) * stride), (dh - 2) * stride)
    for (let y = 2; y < dh - 2; y++) {
      const rm2 = (y - 2) * stride
      const rm1 = (y - 1) * stride
      const r0 = y * stride
      const rp1 = (y + 1) * stride
      const rp2 = (y + 2) * stride
      for (let i = 0; i < stride; i++) {
        blur[r0 + i] = (tmp[rm2 + i] + tmp[rm1 + i] * 4 + tmp[r0 + i] * 6 + tmp[rp1 + i] * 4 + tmp[rp2 + i]) >>> 4
      }
    }
  }

  const hueHist = new Uint32Array(36)
  const tint = [15, 118, 110]
  for (let y = 0; y < dh; y++) {
    const row = y * stride
    for (let x = 0; x < dw; x++) {
      const i = row + x * 4
      const onBand = (x + y) % 48 < 8
      let r = (bufA[i] * 3 - blur[i]) >> 1
      let g = (bufA[i + 1] * 3 - blur[i + 1]) >> 1
      let b = (bufA[i + 2] * 3 - blur[i + 2]) >> 1
      r = r < 0 ? 0 : r > 255 ? 255 : r
      g = g < 0 ? 0 : g > 255 ? 255 : g
      b = b < 0 ? 0 : b > 255 ? 255 : b
      if (onBand) {
        r = ((r * 70 + tint[0] * 30) / 100) | 0
        g = ((g * 70 + tint[1] * 30) / 100) | 0
        b = ((b * 70 + tint[2] * 30) / 100) | 0
      }
      bufA[i] = r
      bufA[i + 1] = g
      bufA[i + 2] = b

      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b
      const delta = maxC - minC
      if (delta > 0) {
        let h =
          maxC === r
            ? ((60 * (g - b)) / delta) | 0
            : maxC === g
              ? 120 + (((60 * (b - r)) / delta) | 0)
              : 240 + (((60 * (r - g)) / delta) | 0)
        if (h < 0) h += 360
        const bin = (h / 10) | 0
        hueHist[bin < 36 ? bin : 35]++
      }
    }
  }
  return bufA
}

async function run() {
  running.value = true
  try {
    const sample = makeSampleRgba(SRC_W, SRC_H)
    const n = iterations.value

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

    const rustMs = +(rust / n).toFixed(1)
    const pureJsMs = +(js / n).toFixed(1)
    const res: BenchmarkEntry = {
      id: uid(),
      operation: 'pixel_pipeline_5pass',
      image_pixels: SRC_W * SRC_H,
      iterations: n,
      rust_wasm_ms: rustMs,
      pure_js_ms: pureJsMs,
      speedup_ratio: +(pureJsMs / Math.max(0.1, rustMs)).toFixed(2),
      created_at: Date.now(),
    }
    last.value = res
    await db.put('benchmark_runs', res)
    history.value = [res, ...history.value].slice(0, 5)
  } catch (e) {
    ui.toast(t('benchmark.failed', { msg: errorMessage(e) }), 'error')
  } finally {
    running.value = false
  }
}
const bar = (v: number): string => {
  if (!last.value) return '0%'
  return Math.min(100, (v / Math.max(last.value.rust_wasm_ms, last.value.pure_js_ms, 0.1)) * 100) + '%'
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-stone-950/50 backdrop-blur-[1px]" @click.self="ui.benchmarkOpen = false">
    <aside class="h-full w-full max-w-md space-y-4 overflow-y-auto bg-[#F8F7F4] p-5 shadow-xl dark:bg-[#141413]">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">{{ t('benchmark.title') }}</h2>
        <button class="btn-ghost" @click="ui.benchmarkOpen = false">{{ t('common.close') }}</button>
      </div>
      <p class="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
        {{ t('benchmark.desc1') }}<b>{{ t('benchmark.descBold1') }}</b>{{ t('benchmark.desc2') }}<code>1600×1200 → 1000×750</code>{{ t('benchmark.desc3') }}<b>Rust WebAssembly</b>{{ t('benchmark.desc4') }}<code>-O3</code>{{ t('benchmark.desc5') }}<b>Pure JavaScript</b>.
      </p>
      <div class="flex items-center gap-2">
        <label class="text-sm font-medium">{{ t('benchmark.iterations') }}</label>
        <select v-model.number="iterations" class="input w-24!"><option :value="3">3×</option><option :value="5">5×</option><option :value="10">10×</option></select>
        <button class="btn-primary ml-auto" :disabled="running" @click="run">{{ running ? t('benchmark.runningBtn') : t('benchmark.startBtn') }}</button>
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
          {{ t('benchmark.resultSentencePrefix', { cmp: last.speedup_ratio >= 1 ? t('benchmark.faster') : t('benchmark.slower') }) }}<b>{{ last.speedup_ratio >= 1 ? last.speedup_ratio + '×' : (1 / last.speedup_ratio).toFixed(2) + '×' }}</b>{{ t('benchmark.resultSentenceSuffix') }}
        </p>
      </div>
      <div v-if="history.length">
        <h3 class="mb-1.5 text-xs font-semibold uppercase tracking-wide text-stone-500">{{ t('benchmark.historyTitle') }}</h3>
        <ul class="space-y-1.5 text-xs">
          <li v-for="h in history" :key="h.id" class="flex justify-between rounded-xl border border-stone-200 bg-white px-3 py-2 dark:border-stone-800 dark:bg-[#1C1B19]">
            <span>{{ new Date(h.created_at).toLocaleTimeString(locale === 'en' ? 'en-US' : 'id-ID') }} · {{ h.iterations }}×</span>
            <span>Rust {{ h.rust_wasm_ms }} ms · JS {{ h.pure_js_ms }} ms</span>
          </li>
        </ul>
      </div>
    </aside>
  </div>
</template>
