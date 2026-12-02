<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import DropZone from './DropZone.vue'
import ResultList from './ResultList.vue'
import ProgressBar from './ProgressBar.vue'
import { useBatch } from '../lib/useBatch'
import { useProgress } from '../lib/useProgress'
import { wasm } from '../lib/wasmClient'
import { db, logJob, uid } from '../lib/db'
import { useStaged, useUi } from '../stores/app'
import { baseName, download, extFor, fmtBytes, getDeviceLimits, isImage, mimeFor, saved, todayId, toJpegIfNeeded } from '../lib/files'

const ui = useUi()
const staged = useStaged()
const { items, running, progress, add, remove, clear, runAll } = useBatch()
const prog = useProgress()
const limits = getDeviceLimits()

const SYSTEM_PRESETS = [
  { id: 'sys-doc', name: 'Verifikasi Lamaran', text: 'KHUSUS VERIFIKASI LAMARAN KERJA', append_date: true, pattern: 'diagonal_repeat', angle: -30, opacity: 38, font_size: 26, color: '#dc2626', spacing: 52 },
  { id: 'sys-bank', name: 'Verifikasi Bank/Fintech', text: 'HANYA UNTUK VERIFIKASI BANK', append_date: true, pattern: 'bottom', angle: 0, opacity: 45, font_size: 24, color: '#dc2626', spacing: 50 },
  { id: 'sys-copy', name: 'Hak Cipta Produk', text: 'HAK CIPTA TOKO ANDA', append_date: false, pattern: 'center', angle: -20, opacity: 30, font_size: 42, color: '#ffffff', spacing: 60 },
]
const custom = ref([])
const f = ref({ ...SYSTEM_PRESETS[0] })
const showAdvanced = ref(false)
const combo = ref(true)
const comboKb = ref(200)
const presetName = ref('')

const colors = [
  ['Merah', '#dc2626'],
  ['Putih', '#ffffff'],
  ['Abu Gelap', '#334155'],
  ['Teal', '#0f766e'],
]

const finalText = computed(() => (f.value.append_date ? `${f.value.text} • ${todayId()}` : f.value.text))
const wmOpts = computed(() => ({
  text: finalText.value,
  pattern: f.value.pattern,
  angle_deg: f.value.angle,
  opacity: f.value.opacity / 100,
  font_size: f.value.font_size,
  color_hex: f.value.color,
  spacing: f.value.spacing,
}))
const compOpts = (maxDim = 0) => ({ format: 'jpeg', quality: 90, max_dim: maxDim, target_kb: combo.value ? comboKb.value : 0 })

onMounted(async () => {
  custom.value = (await db.all('watermark_presets')).sort((a, b) => a.created_at - b.created_at)
})

function applyPreset(p) {
  f.value = { ...p }
}
async function savePreset() {
  const name = presetName.value.trim()
  if (!name) return ui.toast('Beri nama preset dulu', 'error')
  const p = { ...f.value, id: uid(), name, created_at: Date.now() }
  await db.put('watermark_presets', p)
  custom.value.push(p)
  presetName.value = ''
  ui.toast('Preset disimpan di perangkat ini', 'success')
}
async function removePreset(p) {
  await db.del('watermark_presets', p.id)
  custom.value = custom.value.filter((x) => x.id !== p.id)
}

function onFiles(files) {
  const ok = files.filter(isImage)
  if (ok.length < files.length) ui.toast(`${files.length - ok.length} berkas dilewati (bukan JPG/PNG/WebP)`, 'error')
  const room = limits.maxFiles - items.value.length
  let list = ok.slice(0, Math.max(0, room))
  if (ok.length > room) ui.toast(`Maksimal ${limits.maxFiles} file per batch${limits.isMobile ? ' (mode hemat memori HP)' : ''}`, 'error')
  const maxBytes = limits.maxMb * 1024 * 1024
  const big = list.filter((x) => x.size > maxBytes)
  if (big.length) ui.toast(`${big.length} file > ${limits.maxMb} MB dilewati agar memori perangkat aman`, 'error')
  list = list.filter((x) => x.size <= maxBytes)
  add(list)
}

// ---- live preview (debounced) on the first image ----
const previewUrl = ref('')
const previewMs = ref(0)
const previewing = ref(false)
const zoomPreview = ref(false)
let timer
let token = 0
const first = computed(() => items.value[0])

function resetPreview() {
  clearTimeout(timer)
  token++
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = ''
  previewMs.value = 0
  previewing.value = false
}

function schedulePreview() {
  if (!first.value) {
    resetPreview()
    return
  }
  clearTimeout(timer)
  timer = setTimeout(runPreview, 90)
}
async function runPreview() {
  const it = first.value
  if (!it) {
    resetPreview()
    return
  }
  const my = ++token
  previewing.value = true
  try {
    const buffer = await toJpegIfNeeded(it.file)
    const r = await wasm.watermark(buffer, wmOpts.value, { format: 'jpeg', quality: 80, max_dim: 1100, target_kb: 0 })
    if (my !== token) return
    const url = URL.createObjectURL(new Blob([r.bytes], { type: 'image/jpeg' }))
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = url
    previewMs.value = r.ms
  } catch (e) {
    if (my === token) ui.toast(e.message, 'error')
  } finally {
    if (my === token) previewing.value = false
  }
}
watch([wmOpts, () => first.value?.id], schedulePreview, { deep: true })
onBeforeUnmount(resetPreview)

async function processOne(it) {
  const buffer = await toJpegIfNeeded(it.file)
  const r = await wasm.watermark(buffer, wmOpts.value, compOpts())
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
    engine: 'rust_wasm',
    ms: r.ms,
  }
}
async function start() {
  const t0 = performance.now()
  const tot = items.value.length
  prog.start(`Memberi watermark pada ${tot} foto…`, tot === 1 ? 88 : 15)
  await runAll(processOne, limits.concurrency, (doneCount, all) => {
    prog.set(Math.max(5, Math.round((doneCount / Math.max(1, all)) * 98)), `Watermark ${doneCount}/${all} foto…`)
  })
  const done = items.value.filter((i) => i.status === 'done')
  if (!done.length) {
    prog.reset()
    return
  }
  const inB = done.reduce((s, i) => s + i.origSize, 0)
  const outB = done.reduce((s, i) => s + i.result.size, 0)
  const total = Math.round(performance.now() - t0)
  prog.finish(`Selesai! ${done.length} foto terlindungi`)
  ui.toast(`Watermark selesai lokal (${total} ms) · ${fmtBytes(inB)} → ${fmtBytes(outB)}`, 'success')
  logJob(
    { module_type: 'watermark', file_count: done.length, total_input_bytes: inB, total_output_bytes: outB, saved_percent: saved(inB, outB), duration_ms: total },
    done.map((i) => ({ file_extension: extFor(i.result.format), input_bytes: i.origSize, output_bytes: i.result.size, final_quality: i.result.quality, exif_stripped: true, duration_ms: i.result.ms })),
  )
}
const outName = (it) => `${baseName(it.name)}-watermark.${extFor(it.result.format)}`
const downloadOne = (it) => download(it.result.blob, outName(it))
async function downloadZip() {
  const done = items.value.filter((i) => i.status === 'done')
  prog.start(`Menyiapkan ZIP (${done.length} foto)…`, 88)
  try {
    const r = await wasm.zip(done.map(outName), await Promise.all(done.map((i) => i.result.blob.arrayBuffer())))
    download(r.bytes, 'foto-watermark.zip', 'application/zip')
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
</script>

<template>
  <div class="grid gap-5 lg:grid-cols-[350px_1fr]">
    <section class="card space-y-4">
      <div>
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Lindungi Foto &amp; Dokumen</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Beri tanda air aman pada foto atau berkas penting tanpa pernah diunggah.</p>
      </div>

      <div>
        <label class="label">Pilih template cepat</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in SYSTEM_PRESETS" :key="p.id" class="chip chip-off" @click="applyPreset(p)">{{ p.name }}</button>
          <span v-for="p in custom" :key="p.id" class="chip chip-off inline-flex items-center gap-1">
            <button class="cursor-pointer" @click="applyPreset(p)">{{ p.name }}</button>
            <button class="cursor-pointer text-rose-500" aria-label="Hapus preset" @click="removePreset(p)">×</button>
          </span>
        </div>
      </div>

      <div>
        <label class="label">Teks tanda air</label>
        <input v-model="f.text" class="input" maxlength="80" />
        <label class="mt-2 flex items-center gap-2 text-xs text-stone-600 dark:text-stone-300">
          <input v-model="f.append_date" type="checkbox" class="accent-teal-700" />
          Tambahkan tanggal hari ini otomatis ({{ todayId() }})
        </label>
      </div>

      <div>
        <label class="label">Posisi tanda air</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="[v, l] in [['diagonal_repeat', 'Diagonal penuh'], ['top', 'Bagian atas'], ['bottom', 'Bagian bawah'], ['center', 'Tengah'], ['corner', 'Sudut']]" :key="v" class="chip" :class="f.pattern === v ? 'chip-on' : 'chip-off'" @click="f.pattern = v">{{ l }}</button>
        </div>
        <p class="mt-1.5 text-[11px] text-stone-500 dark:text-stone-400">Tip: pilih posisi yang tidak menutupi teks penting agar dokumen tetap mudah terbaca.</p>
      </div>

      <label class="flex items-center gap-2 text-xs font-medium text-stone-700 dark:text-stone-300">
        <input v-model="combo" type="checkbox" class="accent-teal-700" />
        Sekalian kecilkan &lt;
        <select v-model.number="comboKb" class="input w-24! py-1! text-xs!" :disabled="!combo"><option :value="100">100 KB</option><option :value="200">200 KB</option><option :value="500">500 KB</option></select>
        &amp; hapus GPS
      </label>

      <button type="button" class="adv-toggle" @click="showAdvanced = !showAdvanced">
        <span>Atur gaya, warna &amp; simpan preset</span>
        <span>{{ showAdvanced ? '▴' : '▾' }}</span>
      </button>

      <div v-if="showAdvanced" class="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/50 p-3.5 dark:border-stone-800 dark:bg-stone-900/40">
        <div class="grid grid-cols-2 gap-3">
          <div><label class="label">Kemiringan: {{ f.angle }}°</label><input v-model.number="f.angle" type="range" min="-45" max="45" class="w-full accent-teal-700" /></div>
          <div><label class="label">Transparansi: {{ f.opacity }}%</label><input v-model.number="f.opacity" type="range" min="10" max="70" class="w-full accent-teal-700" /></div>
          <div><label class="label">Ukuran huruf: {{ f.font_size }}</label><input v-model.number="f.font_size" type="range" min="14" max="64" class="w-full accent-teal-700" /></div>
          <div><label class="label">Jarak pola: {{ f.spacing }}</label><input v-model.number="f.spacing" type="range" min="10" max="160" class="w-full accent-teal-700" /></div>
        </div>

        <div>
          <label class="label">Warna teks</label>
          <div class="flex items-center gap-2">
            <button v-for="[n, c] in colors" :key="c" class="h-7 w-7 cursor-pointer rounded-full border-2" :class="f.color === c ? 'border-teal-600 ring-2 ring-teal-600/30' : 'border-stone-300'" :style="{ background: c }" :title="n" @click="f.color = c" />
            <input v-model="f.color" type="color" class="h-7 w-9 cursor-pointer rounded" />
          </div>
        </div>

        <div class="flex gap-2 border-t border-stone-200 pt-3 dark:border-stone-800">
          <input v-model="presetName" class="input" placeholder="Simpan template saya" maxlength="40" />
          <button class="btn-ghost shrink-0" @click="savePreset">Simpan</button>
        </div>
      </div>
    </section>

    <section class="space-y-3.5">
      <DropZone
        :label="`Pilih foto atau dokumen (maks ${limits.maxFiles} foto, ${limits.maxMb} MB/foto)`"
        hint="100% diproses di perangkat Anda — tidak pernah keluar ke internet"
        :show-steps="!items.length"
        :steps="['1. Pilih foto / berkas', '2. Cek pratinjau langsung', '3. Unduh atau kirim ke PDF']"
        @files="onFiles"
      />

      <div v-if="first" class="card">
        <div class="mb-2 flex items-center justify-between text-xs text-stone-500">
          <span>Pratinjau langsung · klik gambar untuk perbesar</span>
          <span v-if="previewing">memperbarui…</span><span v-else-if="previewMs">{{ previewMs }} ms</span>
        </div>
        <img v-if="previewUrl" :src="previewUrl" class="mx-auto max-h-100 cursor-zoom-in rounded-xl" alt="Pratinjau watermark" @click="zoomPreview = true" />
        <div v-else class="py-10 text-center text-sm text-stone-400">Menyiapkan pratinjau…</div>
      </div>

      <div v-if="zoomPreview && previewUrl" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="zoomPreview = false">
        <div class="max-h-[90vh] w-full max-w-4xl overflow-auto rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
          <div class="mb-2 flex items-center justify-between">
            <p class="text-sm font-semibold">Pratinjau Watermark ({{ first?.name }})</p>
            <button class="btn-ghost" @click="zoomPreview = false">Tutup</button>
          </div>
          <img :src="previewUrl" class="mx-auto max-h-[76vh] rounded-xl" alt="" />
        </div>
      </div>

      <div v-if="items.length" class="flex flex-wrap items-center gap-2">
        <button class="btn-primary" :disabled="running" @click="start">{{ running ? `Memproses ${progress.done}/${progress.total}…` : `Terapkan ke ${items.length} Foto` }}</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="downloadZip">Unduh Semua (.ZIP)</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="toPdf(doneItems)">Gabung ke Foto → PDF</button>
        <button class="btn-danger" :disabled="running" @click="clear">Bersihkan</button>
      </div>
      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />
      <ResultList :items="items" @remove="remove" @download="downloadOne" @to-pdf="(it) => toPdf([it])" />
    </section>
  </div>
</template>
