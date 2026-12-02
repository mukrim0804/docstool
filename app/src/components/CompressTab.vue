<script setup>
import { ref, computed, onMounted } from 'vue'
import DropZone from './DropZone.vue'
import ResultList from './ResultList.vue'
import ProgressBar from './ProgressBar.vue'
import { useBatch } from '../lib/useBatch'
import { useProgress } from '../lib/useProgress'
import { wasm } from '../lib/wasmClient'
import { db, getSettings, logJob, saveSettings, uid } from '../lib/db'
import { useStaged, useUi } from '../stores/app'
import { baseName, download, extFor, fmtBytes, getDeviceLimits, isImage, mimeFor, saved, toJpegIfNeeded } from '../lib/files'

const ui = useUi()
const staged = useStaged()
const { items, running, progress, add, remove, clear, runAll } = useBatch()
const prog = useProgress()
const limits = getDeviceLimits()

const SYSTEM_PRESETS = [
  { id: 'sys-cpns', name: 'Berkas CPNS < 200 KB', mode: 'target', target_kb: 200, quality: 80, format: 'jpeg', max_dim: 1920, is_system_default: true },
  { id: 'sys-produk', name: 'Foto Produk < 300 KB', mode: 'target', target_kb: 300, quality: 82, format: 'jpeg', max_dim: 1600, is_system_default: true },
  { id: 'sys-ringan', name: 'Upload Cepat < 100 KB', mode: 'target', target_kb: 100, quality: 75, format: 'jpeg', max_dim: 1280, is_system_default: true },
  { id: 'sys-tajam', name: 'Kualitas Tajam (Q88)', mode: 'manual', target_kb: 0, quality: 88, format: 'jpeg', max_dim: 0, is_system_default: true },
]

const customPresets = ref([])
const presetName = ref('')
const showAdvanced = ref(false)
const mode = ref('target') // target | manual
const targetKb = ref(200)
const customKb = ref('')
const quality = ref(80)
const format = ref('jpeg')
const maxDim = ref(0)

const presets = [100, 200, 500, 1024]
const effectiveKb = computed(() => (customKb.value ? Math.max(10, parseInt(customKb.value) || 0) : targetKb.value))

onMounted(async () => {
  try {
    const s = await getSettings()
    if (s.default_target_kb) targetKb.value = s.default_target_kb
    if (s.default_image_format === 'png' || s.default_image_format === 'jpeg') format.value = s.default_image_format
    customPresets.value = (await db.all('compression_presets')).sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
  } catch {}
})

function applyPreset(p) {
  mode.value = p.mode === 'manual' ? 'manual' : 'target'
  format.value = p.format === 'png' ? 'png' : 'jpeg'
  quality.value = p.quality || 80
  maxDim.value = p.max_dim || 0
  if (mode.value === 'target') {
    const kb = p.target_kb || 200
    if (presets.includes(kb)) {
      targetKb.value = kb
      customKb.value = ''
    } else {
      customKb.value = String(kb)
    }
  }
}

async function savePreset() {
  const name = presetName.value.trim()
  if (!name) return ui.toast('Beri nama preset dulu', 'error')
  const p = {
    id: uid(),
    name,
    mode: mode.value,
    output_format: mode.value === 'target' ? 'jpeg' : format.value,
    format: mode.value === 'target' ? 'jpeg' : format.value,
    target_kb: mode.value === 'target' ? effectiveKb.value : null,
    quality: quality.value,
    max_dim: maxDim.value,
    strip_exif: true,
    is_system_default: false,
    created_at: Date.now(),
  }
  await db.put('compression_presets', p)
  customPresets.value.push(p)
  presetName.value = ''
  ui.toast('Preset disimpan di perangkat ini', 'success')
}

async function removePreset(p) {
  await db.del('compression_presets', p.id)
  customPresets.value = customPresets.value.filter((x) => x.id !== p.id)
}

function onFiles(files) {
  const ok = files.filter(isImage)
  if (ok.length < files.length) ui.toast(`${files.length - ok.length} berkas dilewati (bukan JPG/PNG/WebP)`, 'error')
  const room = limits.maxFiles - items.value.length
  let list = ok.slice(0, Math.max(0, room))
  if (ok.length > room) ui.toast(`Maksimal ${limits.maxFiles} file per batch${limits.isMobile ? ' (mode hemat memori HP)' : ''}`, 'error')
  const maxBytes = limits.maxMb * 1024 * 1024
  const big = list.filter((f) => f.size > maxBytes)
  if (big.length) ui.toast(`${big.length} file > ${limits.maxMb} MB dilewati agar memori perangkat aman`, 'error')
  list = list.filter((f) => f.size <= maxBytes)
  add(list)
}

async function processOne(it) {
  const wantPng = mode.value === 'manual' && format.value === 'png'
  const buffer = await toJpegIfNeeded(it.file, wantPng)
  const opts = {
    format: mode.value === 'target' ? 'jpeg' : format.value,
    quality: quality.value,
    max_dim: maxDim.value,
    target_kb: mode.value === 'target' ? effectiveKb.value : 0,
  }
  const r = await wasm.compress(buffer, opts)
  const blob = new Blob([r.bytes], { type: mimeFor(r.meta.format) })
  return {
    blob,
    url: URL.createObjectURL(blob),
    size: r.meta.outputBytes,
    width: r.meta.width,
    height: r.meta.height,
    format: r.meta.format,
    quality: r.meta.finalQuality,
    targetMet: r.meta.targetMet,
    engine: r.meta.engine || 'rust_wasm',
    ms: r.ms,
  }
}

async function start() {
  saveSettings({ default_target_kb: effectiveKb.value, default_image_format: format.value })
  const t0 = performance.now()
  const totalCount = items.value.length
  prog.start(`Mengecilkan ${totalCount} foto…`, totalCount === 1 ? 88 : 15)
  await runAll(processOne, limits.concurrency, (doneCount, tot) => {
    prog.set(Math.max(5, Math.round((doneCount / Math.max(1, tot)) * 98)), `Mengecilkan ${doneCount}/${tot} foto…`)
  })
  const done = items.value.filter((i) => i.status === 'done')
  if (!done.length) {
    prog.reset()
    return
  }
  const inB = done.reduce((s, i) => s + i.origSize, 0)
  const outB = done.reduce((s, i) => s + i.result.size, 0)
  const total = Math.round(performance.now() - t0)
  const usedFallback = done.some((i) => i.result.engine === 'canvas_fallback')
  const engineLabel = usedFallback ? 'Mode Cadangan' : 'Rust WASM'
  prog.finish(`Selesai! ${done.length} foto hemat ${saved(inB, outB)}%`)
  ui.toast(`Selesai lokal (${engineLabel}, ${total} ms) · Hemat ${saved(inB, outB)}% (${fmtBytes(inB)} → ${fmtBytes(outB)})`, 'success')
  logJob(
    {
      module_type: 'compress',
      file_count: done.length,
      total_input_bytes: inB,
      total_output_bytes: outB,
      saved_percent: saved(inB, outB),
      duration_ms: total,
      engine: usedFallback ? 'canvas_fallback' : 'rust_wasm',
    },
    done.map((i) => ({
      file_extension: extFor(i.result.format),
      input_bytes: i.origSize,
      output_bytes: i.result.size,
      final_quality: i.result.quality,
      exif_stripped: true,
      duration_ms: i.result.ms,
    })),
  )
}

const outName = (it) => `${baseName(it.name)}-compressed.${extFor(it.result.format)}`
function downloadOne(it) {
  download(it.result.blob, outName(it))
}
async function downloadZip() {
  const done = items.value.filter((i) => i.status === 'done')
  prog.start(`Menyiapkan ZIP (${done.length} foto)…`, 88)
  try {
    const buffers = await Promise.all(done.map((i) => i.result.blob.arrayBuffer()))
    const r = await wasm.zip(done.map(outName), buffers)
    download(r.bytes, 'foto-terkompresi.zip', 'application/zip')
    prog.finish('ZIP siap diunduh!')
  } catch (e) {
    prog.reset()
    ui.toast('Gagal membuat ZIP: ' + e.message, 'error')
  }
}
function toPdf(list) {
  staged.add(list.map((i) => ({ name: outName(i), blob: i.result.blob })))
  ui.toast(`${list.length} foto dikirim ke tab Foto → PDF`, 'success')
  ui.tab = 'pdf'
}
const doneItems = computed(() => items.value.filter((i) => i.status === 'done'))
const summary = computed(() => {
  if (!doneItems.value.length) return null
  const inB = doneItems.value.reduce((s, i) => s + i.origSize, 0)
  const outB = doneItems.value.reduce((s, i) => s + i.result.size, 0)
  const avgMs = Math.round(doneItems.value.reduce((s, i) => s + i.result.ms, 0) / doneItems.value.length)
  return { count: doneItems.value.length, inB, outB, savedB: Math.max(0, inB - outB), pct: saved(inB, outB), avgMs }
})
</script>

<template>
  <div class="grid gap-5 lg:grid-cols-[340px_1fr]">
    <section class="card space-y-4">
      <div>
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Kecilkan Ukuran Foto</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Pas untuk syarat upload CPNS, lamaran kerja, atau foto produk.</p>
      </div>

      <div>
        <label class="label">Pilih cepat (1 klik)</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in SYSTEM_PRESETS" :key="p.id" class="chip chip-off" @click="applyPreset(p)">{{ p.name }}</button>
          <span v-for="p in customPresets" :key="p.id" class="chip chip-off inline-flex items-center gap-1">
            <button class="cursor-pointer" @click="applyPreset(p)">{{ p.name }}</button>
            <button class="cursor-pointer text-rose-500" aria-label="Hapus preset" @click="removePreset(p)">×</button>
          </span>
        </div>
      </div>

      <div v-if="mode === 'target'" class="space-y-2">
        <label class="label">Kecilkan sampai di bawah</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in presets" :key="p" class="chip" :class="!customKb && targetKb === p ? 'chip-on' : 'chip-off'" @click="((targetKb = p), (customKb = ''))">
            &lt; {{ p >= 1024 ? p / 1024 + ' MB' : p + ' KB' }}
          </button>
        </div>
        <input v-model="customKb" class="input" type="number" min="10" placeholder="Atau ketik ukuran KB sendiri (mis. 150)" />
      </div>

      <button type="button" class="adv-toggle" @click="showAdvanced = !showAdvanced">
        <span>Pengaturan lanjutan</span>
        <span>{{ showAdvanced ? '▴' : '▾' }}</span>
      </button>

      <div v-if="showAdvanced" class="space-y-3.5 rounded-xl border border-stone-200/80 bg-stone-50/50 p-3.5 dark:border-stone-800 dark:bg-stone-900/40">
        <div>
          <label class="label">Mode kompresi</label>
          <div class="flex gap-2">
            <button class="chip" :class="mode === 'target' ? 'chip-on' : 'chip-off'" @click="mode = 'target'">Otomatis (Target KB)</button>
            <button class="chip" :class="mode === 'manual' ? 'chip-on' : 'chip-off'" @click="mode = 'manual'">Manual</button>
          </div>
        </div>

        <div v-if="mode === 'manual'" class="space-y-3">
          <div>
            <label class="label">Format hasil</label>
            <select v-model="format" class="input">
              <option value="jpeg">JPG (ukuran paling kecil)</option>
              <option value="png">PNG (tanpa penurunan kualitas)</option>
            </select>
          </div>
          <div v-if="format === 'jpeg'">
            <label class="label">Kualitas gambar: {{ quality }}%</label>
            <input v-model.number="quality" type="range" min="10" max="95" class="w-full accent-teal-700" />
          </div>
        </div>

        <div>
          <label class="label">Perkecil dimensi foto (opsional)</label>
          <select v-model.number="maxDim" class="input">
            <option :value="0">Biarkan ukuran asli</option>
            <option :value="1920">Maks. 1920 px (Full HD)</option>
            <option :value="1600">Maks. 1600 px (Produk)</option>
            <option :value="1280">Maks. 1280 px (Web)</option>
            <option :value="800">Maks. 800 px (Ringan)</option>
          </select>
        </div>

        <div class="flex gap-2 border-t border-stone-200 pt-3 dark:border-stone-800">
          <input v-model="presetName" class="input" placeholder="Simpan sebagai preset baru" maxlength="40" />
          <button class="btn-ghost shrink-0" @click="savePreset">Simpan</button>
        </div>
      </div>

      <p class="soft-note">
        Data lokasi GPS &amp; info kamera dihapus otomatis demi privasi Anda.
      </p>
    </section>

    <section class="space-y-3.5">
      <DropZone
        :label="`Tarik foto ke sini (maks ${limits.maxFiles} foto, ${limits.maxMb} MB/foto)`"
        hint="Mendukung JPG, PNG, dan WebP · aman diproses di perangkat Anda"
        :show-steps="!items.length"
        :steps="['1. Pilih foto', '2. Pilih target KB', '3. Unduh satuan / ZIP']"
        @files="onFiles"
      />

      <div v-if="items.length" class="flex flex-wrap items-center gap-2">
        <button class="btn-primary" :disabled="running" @click="start">
          {{ running ? `Memproses ${progress.done}/${progress.total}…` : `Kecilkan ${items.length} Foto` }}
        </button>
        <button v-if="doneItems.length" class="btn-ghost" @click="downloadZip">Unduh Semua (.ZIP)</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="toPdf(doneItems)">Gabung ke Foto → PDF</button>
        <button class="btn-danger" :disabled="running" @click="clear">Bersihkan</button>
      </div>

      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />

      <div v-if="summary" class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-xs text-teal-900 dark:border-teal-900 dark:bg-teal-950/50 dark:text-teal-200">
        <span><b>{{ summary.count }} foto selesai:</b> {{ fmtBytes(summary.inB) }} → <b>{{ fmtBytes(summary.outB) }}</b></span>
        <span>Hemat <b>{{ fmtBytes(summary.savedB) }} ({{ summary.pct }}%)</b></span>
        <span class="ml-auto">Rata-rata {{ summary.avgMs }} ms/foto</span>
      </div>

      <ResultList :items="items" @remove="remove" @download="downloadOne" @to-pdf="(it) => toPdf([it])" />
    </section>
  </div>
</template>
