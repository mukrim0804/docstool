<script setup>
import { ref, computed, onActivated, onBeforeUnmount, onMounted } from 'vue'
import DropZone from './DropZone.vue'
import ProgressBar from './ProgressBar.vue'
import { wasm } from '../lib/wasmClient'
import { getSettings, logJob, saveSettings, uid } from '../lib/db'
import { useProgress } from '../lib/useProgress'
import { useStaged, useUi } from '../stores/app'
import { download, fmtBytes, isImage, rotateImageBlob, toJpegIfNeeded } from '../lib/files'

const ui = useUi()
const staged = useStaged()
const pages = ref([])
const busy = ref(false)
const prog = useProgress()
const pageSize = ref('a4_portrait')
const margin = ref(10)
const quality = ref('standard')
const fileName = ref('berkas-gabungan')
const dragIndex = ref(-1)
const overIndex = ref(-1)

function addBlobs(list) {
  for (const e of list) pages.value.push({ id: uid(), name: e.name, blob: e.blob, url: URL.createObjectURL(e.blob) })
}
function pullStaged() {
  const got = staged.take('img_to_pdf')
  if (got.length) addBlobs(got)
}
onMounted(async () => {
  pullStaged()
  try {
    const s = await getSettings()
    if (s.default_pdf_page_size) pageSize.value = s.default_pdf_page_size
    if (typeof s.default_pdf_margin_mm === 'number') margin.value = s.default_pdf_margin_mm
  } catch {}
})
onActivated(pullStaged)
onBeforeUnmount(() => pages.value.forEach((p) => URL.revokeObjectURL(p.url)))

function onFiles(files) {
  const ok = files.filter(isImage)
  if (ok.length < files.length) ui.toast(`${files.length - ok.length} berkas dilewati`, 'error')
  addBlobs(ok.map((f) => ({ name: f.name, blob: f })))
}
function remove(i) {
  URL.revokeObjectURL(pages.value[i].url)
  pages.value.splice(i, 1)
}
function move(i, d) {
  const j = i + d
  if (j < 0 || j >= pages.value.length) return
  const [x] = pages.value.splice(i, 1)
  pages.value.splice(j, 0, x)
}
async function rotate(i) {
  const p = pages.value[i]
  try {
    const blob = await rotateImageBlob(p.blob, 90)
    URL.revokeObjectURL(p.url)
    p.blob = blob
    p.url = URL.createObjectURL(blob)
  } catch (e) {
    ui.toast('Gagal memutar: ' + e.message, 'error')
  }
}
function drop(to) {
  const from = dragIndex.value
  dragIndex.value = overIndex.value = -1
  if (from < 0 || from === to) return
  const [x] = pages.value.splice(from, 1)
  pages.value.splice(to, 0, x)
}
function clear() {
  pages.value.forEach((p) => URL.revokeObjectURL(p.url))
  pages.value = []
}

const info = ref(null)
async function build() {
  saveSettings({ default_pdf_page_size: pageSize.value, default_pdf_margin_mm: margin.value })
  busy.value = true
  const t0 = performance.now()
  prog.start(`Menyiapkan ${pages.value.length} foto…`)
  try {
    const buffers = []
    for (let i = 0; i < pages.value.length; i++) {
      prog.set(5 + ((i + 1) / pages.value.length) * 55, `Membaca foto ${i + 1}/${pages.value.length}…`)
      buffers.push(await toJpegIfNeeded(pages.value[i].blob))
    }
    prog.phase(62, 95, 'Menyusun halaman PDF…')
    const inB = pages.value.reduce((s, p) => s + p.blob.size, 0)
    const r = await wasm.imagesToPdf(buffers, { page_size: pageSize.value, margin_mm: margin.value, quality: quality.value })
    const blob = new Blob([r.bytes], { type: 'application/pdf' })
    const name = (fileName.value.trim() || 'berkas-gabungan') + '.pdf'
    download(blob, name)
    const total = Math.round(performance.now() - t0)
    info.value = { pages: pages.value.length, size: blob.size, ms: r.ms }
    prog.finish(`PDF ${pages.value.length} halaman selesai!`)
    ui.toast(`PDF ${pages.value.length} halaman (${fmtBytes(blob.size)}) dibuat lokal dalam ${total} ms`, 'success')
    logJob({ module_type: 'img_to_pdf', file_count: pages.value.length, total_input_bytes: inB, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total }, [{ file_extension: 'pdf', input_bytes: inB, output_bytes: blob.size, page_count: pages.value.length, exif_stripped: true, duration_ms: r.ms }])
  } catch (e) {
    prog.reset()
    ui.toast(e.message, 'error')
  } finally {
    busy.value = false
  }
}
const canBuild = computed(() => pages.value.length > 0 && !busy.value)
const totalSize = computed(() => pages.value.reduce((s, p) => s + (p.blob?.size || 0), 0))
async function rotateAll() {
  for (let i = 0; i < pages.value.length; i++) await rotate(i)
}
</script>

<template>
  <div class="grid gap-5 lg:grid-cols-[330px_1fr]">
    <section class="card space-y-4">
      <div>
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Susun Foto Jadi 1 PDF</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Gabungkan foto ijazah, sertifikat, atau catatan menjadi berkas PDF rapi.</p>
      </div>
      <div>
        <label class="label">Ukuran kertas</label>
        <select v-model="pageSize" class="input">
          <option value="a4_portrait">A4 Tegak (Portrait)</option>
          <option value="a4_landscape">A4 Mendatar (Landscape)</option>
          <option value="f4">F4 / Folio</option>
          <option value="fit">Ikuti ukuran asli foto</option>
        </select>
      </div>
      <div>
        <label class="label">Batas tepi (margin)</label>
        <select v-model.number="margin" class="input">
          <option :value="0">Tanpa margin (penuh)</option>
          <option :value="10">Rapi (10 mm)</option>
          <option :value="15">Lega (15 mm)</option>
        </select>
      </div>
      <div>
        <label class="label">Kualitas gambar di PDF</label>
        <div class="flex gap-1.5">
          <button v-for="[v, l] in [['light', 'Ringan'], ['standard', 'Standar'], ['sharp', 'Tajam']]" :key="v" class="chip" :class="quality === v ? 'chip-on' : 'chip-off'" @click="quality = v">{{ l }}</button>
        </div>
      </div>
      <div>
        <label class="label">Nama file hasil</label>
        <input v-model="fileName" class="input" />
      </div>
      <button class="btn-primary w-full" :disabled="!canBuild" @click="build">{{ busy ? 'Menyusun PDF…' : `Buat PDF (${pages.length} Halaman)` }}</button>
      <p v-if="info" class="soft-note">Terakhir dibuat: {{ info.pages }} halaman · {{ fmtBytes(info.size) }} · {{ info.ms }} ms</p>
    </section>

    <section class="space-y-3.5">
      <DropZone
        label="Pilih foto berkas (ijazah, sertifikat, transkrip…)"
        hint="Bisa juga dikirim langsung dari tab Kompres Foto atau Watermark Picture"
        :show-steps="!pages.length"
        :steps="['1. Pilih foto', '2. Urutkan / putar', '3. Buat & unduh PDF']"
        @files="onFiles"
      />
      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />
      <div v-if="pages.length" class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-xs text-stone-500">{{ pages.length }} foto ({{ fmtBytes(totalSize) }}) · seret kartu atau pakai ◀/▶ untuk atur urutan.</p>
        <div class="flex gap-2">
          <button class="btn-ghost py-1! text-xs!" @click="rotateAll">Putar Semua 90°</button>
          <button class="btn-danger py-1! text-xs!" @click="clear">Bersihkan</button>
        </div>
      </div>
      <ul class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
        <li
          v-for="(p, i) in pages"
          :key="p.id"
          draggable="true"
          class="card cursor-grab p-2.5! transition"
          :class="{ 'drag-over': overIndex === i, 'opacity-50': dragIndex === i }"
          @dragstart="dragIndex = i"
          @dragover.prevent="overIndex = i"
          @dragend="dragIndex = overIndex = -1"
          @drop.prevent="drop(i)"
        >
          <div class="relative">
            <img :src="p.url" class="aspect-3/4 w-full rounded-xl bg-stone-100 object-contain dark:bg-stone-800" alt="" />
            <span class="absolute left-1.5 top-1.5 rounded-lg bg-teal-700 px-2 py-0.5 text-xs font-bold text-white">{{ i + 1 }}</span>
          </div>
          <p class="mt-1.5 truncate text-xs font-medium text-stone-700 dark:text-stone-300" :title="p.name">{{ p.name }}</p>
          <div class="mt-1.5 flex justify-between gap-1">
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" aria-label="Geser kiri" @click="move(i, -1)">◀</button>
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" aria-label="Putar 90°" @click="rotate(i)">⟳</button>
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" aria-label="Geser kanan" @click="move(i, 1)">▶</button>
            <button class="btn-danger min-h-0! px-2! py-1! text-xs!" aria-label="Hapus" @click="remove(i)">✕</button>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
