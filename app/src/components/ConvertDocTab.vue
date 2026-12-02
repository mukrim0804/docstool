<script setup>
import { ref, onBeforeUnmount } from 'vue'
import DropZone from './DropZone.vue'
import ProgressBar from './ProgressBar.vue'
import { wasm } from '../lib/wasmClient'
import { logJob, uid } from '../lib/db'
import { extractPageLayout } from '../lib/pdfLayout'
import { useProgress } from '../lib/useProgress'
import { useUi } from '../stores/app'
import { baseName, canvasToBlob, download, fmtBytes, isDocx, isPdf, parseRanges } from '../lib/files'

const ui = useUi()
const mode = ref('pdf2word') // pdf2word | word2pdf | pdf2img
const busy = ref(false)
const prog = useProgress()

async function openPdfJs(buffer) {
  const pdfjs = await import('pdfjs-dist')
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise
  return { doc, OPS: pdfjs.OPS }
}

// ======================= 1. PDF -> GAMBAR =======================
const imgPdf = ref(null)
const imgFormat = ref('jpeg')
const imgQuality = ref(88)
const imgDpi = ref(150)
const imgRange = ref('')
const rendered = ref([])
const zoomImg = ref(null)

function clearRendered() {
  rendered.value.forEach((r) => URL.revokeObjectURL(r.url))
  rendered.value = []
}

async function onImgPdf(list) {
  const f = list.find(isPdf)
  if (!f) return ui.toast('Pilih berkas PDF', 'error')
  const buffer = await f.arrayBuffer()
  try {
    const meta = (await wasm.inspectPdf(buffer)).meta
    if (meta.is_encrypted) return ui.toast('PDF dilindungi kata sandi — buka proteksinya dulu', 'error')
    clearRendered()
    imgPdf.value = { name: f.name, size: f.size, buffer, count: meta.page_count }
  } catch (e) {
    ui.toast(e.message, 'error')
  }
}

async function convertPdfToImages() {
  if (!imgPdf.value) return
  let pages = Array.from({ length: imgPdf.value.count }, (_, i) => i + 1)
  if (imgRange.value.trim()) {
    const parsed = parseRanges(imgRange.value, imgPdf.value.count)
    if (!parsed || !parsed.length) return ui.toast('Format rentang tidak valid. Contoh: 1-3, 5', 'error')
    pages = parsed
  }

  clearRendered()
  busy.value = true
  const t0 = performance.now()
  prog.start(`Memuat PDF (${pages.length} halaman)…`)

  try {
    const { doc } = await openPdfJs(imgPdf.value.buffer)
    const scale = imgDpi.value / 72
    const mime = imgFormat.value === 'png' ? 'image/png' : 'image/jpeg'
    const ext = imgFormat.value === 'png' ? 'png' : 'jpg'
    let totalOut = 0

    for (let idx = 0; idx < pages.length; idx++) {
      const pn = pages[idx]
      prog.set(5 + ((idx + 0.3) / pages.length) * 90, `Mengubah halaman ${pn} (${idx + 1}/${pages.length})…`)
      const page = await doc.getPage(pn)
      const vp = page.getViewport({ scale })
      const c = document.createElement('canvas')
      c.width = Math.ceil(vp.width)
      c.height = Math.ceil(vp.height)
      const ctx = c.getContext('2d')
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, c.width, c.height)
      }
      await page.render({ canvasContext: ctx, viewport: vp }).promise
      const blob = await canvasToBlob(c, mime, imgQuality.value / 100)
      totalOut += blob.size
      rendered.value.push({
        id: uid(),
        page: pn,
        url: URL.createObjectURL(blob),
        blob,
        width: c.width,
        height: c.height,
        size: blob.size,
        ext,
      })
      page.cleanup()
      prog.set(5 + ((idx + 1) / pages.length) * 90, `Halaman ${pn} selesai (${idx + 1}/${pages.length})`)
    }
    doc.destroy()

    const total = Math.round(performance.now() - t0)
    prog.finish(`Selesai! ${rendered.value.length} gambar siap diunduh`)
    ui.toast(`${rendered.value.length} halaman PDF diubah ke ${ext.toUpperCase()} dalam ${total} ms`, 'success')
    logJob(
      { module_type: 'pdf_to_img', file_count: rendered.value.length, total_input_bytes: imgPdf.value.size, total_output_bytes: totalOut, saved_percent: 0, duration_ms: total },
      [{ file_extension: ext, input_bytes: imgPdf.value.size, output_bytes: totalOut, page_count: rendered.value.length, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast('Gagal konversi PDF ke gambar: ' + e.message, 'error')
  } finally {
    busy.value = false
  }
}

function downloadOneImg(it) {
  download(it.blob, `${baseName(imgPdf.value.name)}-hal-${String(it.page).padStart(2, '0')}.${it.ext}`)
}

async function downloadAllImgsZip() {
  if (!rendered.value.length) return
  busy.value = true
  prog.start('Menyiapkan arsip .ZIP…', 88)
  try {
    const names = rendered.value.map((r) => `${baseName(imgPdf.value.name)}-hal-${String(r.page).padStart(2, '0')}.${r.ext}`)
    const buffers = await Promise.all(rendered.value.map((r) => r.blob.arrayBuffer()))
    const z = await wasm.zip(names, buffers)
    download(z.bytes, `${baseName(imgPdf.value.name)}-gambar.zip`, 'application/zip')
    prog.finish('ZIP siap diunduh!')
  } catch (e) {
    prog.reset()
    ui.toast('Gagal membuat ZIP: ' + e.message, 'error')
  } finally {
    busy.value = false
  }
}

// ======================= 2. PDF -> WORD (.DOCX) PRESISI LAYOUT =======================
const wordPdf = ref(null)
const includeScanImages = ref(true)
const wordResult = ref(null)

async function onWordPdf(list) {
  const f = list.find(isPdf)
  if (!f) return ui.toast('Pilih berkas PDF', 'error')
  const buffer = await f.arrayBuffer()
  try {
    const meta = (await wasm.inspectPdf(buffer)).meta
    if (meta.is_encrypted) return ui.toast('PDF dilindungi kata sandi — buka proteksinya dulu', 'error')
    wordPdf.value = { name: f.name, size: f.size, buffer, count: meta.page_count }
    wordResult.value = null
  } catch (e) {
    ui.toast(e.message, 'error')
  }
}

async function convertPdfToWord() {
  if (!wordPdf.value) return
  busy.value = true
  wordResult.value = null
  const t0 = performance.now()
  prog.start('Membaca tata letak halaman PDF…')

  try {
    const { doc, OPS } = await openPdfJs(wordPdf.value.buffer)
    const count = doc.numPages
    const pagesOut = []
    const scanBuffers = []
    let textPages = 0
    let scanPages = 0

    for (let n = 1; n <= count; n++) {
      prog.set(5 + ((n - 0.5) / count) * 75, `Membaca layout halaman ${n}/${count}…`)
      const page = await doc.getPage(n)
      const layout = await extractPageLayout(page, OPS)

      if (layout.charCount >= 12) {
        textPages++
        const { charCount: _, ...clean } = layout
        pagesOut.push(clean)
      } else {
        scanPages++
        const { charCount: _, ...clean } = layout
        if (includeScanImages.value) {
          const vp = page.getViewport({ scale: 1.6 })
          const c = document.createElement('canvas')
          c.width = Math.ceil(vp.width)
          c.height = Math.ceil(vp.height)
          const ctx = c.getContext('2d')
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, c.width, c.height)
          await page.render({ canvasContext: ctx, viewport: vp }).promise
          const blob = await canvasToBlob(c, 'image/jpeg', 0.85)
          const idx = scanBuffers.length
          scanBuffers.push(await blob.arrayBuffer())
          pagesOut.push({ ...clean, image_index: idx, image_width: c.width, image_height: c.height })
        } else {
          pagesOut.push(clean)
        }
      }
      page.cleanup()
      prog.set(5 + (n / count) * 75, `Layout halaman ${n}/${count} selesai`)
    }
    doc.destroy()

    prog.phase(82, 96, 'Menyusun dokumen Word (.docx)…')
    const r = await wasm.buildDocx({ pages: pagesOut }, scanBuffers)
    const blob = new Blob([r.bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    const outName = `${baseName(wordPdf.value.name)}.docx`
    download(blob, outName)

    const total = Math.round(performance.now() - t0)
    wordResult.value = { pages: count, textPages, scanPages, size: blob.size, ms: total, blob, outName, previewPages: pagesOut }
    prog.finish('Dokumen Word (.docx) siap!')
    ui.toast(`PDF → Word selesai (${count} hlm, ${fmtBytes(blob.size)}) dalam ${total} ms`, 'success')
    logJob(
      { module_type: 'pdf_to_word', file_count: 1, total_input_bytes: wordPdf.value.size, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'docx', input_bytes: wordPdf.value.size, output_bytes: blob.size, page_count: count, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast('Gagal konversi PDF ke Word: ' + e.message, 'error')
  } finally {
    busy.value = false
  }
}

function splitPreviewRuns(p) {
  const tabIdx = p.runs?.findIndex((r) => r.tab_before) ?? -1
  if (tabIdx > 0 && p.tabs?.some((t) => t.align === 'right')) {
    return { split: true, left: p.runs.slice(0, tabIdx), right: p.runs.slice(tabIdx) }
  }
  return { split: false, runs: p.runs || [] }
}

// ======================= 3. WORD (.DOCX) -> PDF =======================
const docxFile = ref(null)
const docxHtml = ref('')
const docxWarnings = ref(0)
const docxPageSize = ref('a4_portrait')
const docxMargin = ref(18)
const docxResult = ref(null)

async function onDocxFile(list) {
  const f = list.find(isDocx)
  if (!f) return ui.toast('Pilih berkas Word berformat .docx (bukan .doc lama)', 'error')
  busy.value = true
  docxHtml.value = ''
  docxResult.value = null
  prog.start('Membaca pratinjau dokumen Word…', 85)
  try {
    const buffer = await f.arrayBuffer()
    docxFile.value = { name: f.name, size: f.size, buffer }
    const mammoth = await import('mammoth')
    const res = await mammoth.convertToHtml({ arrayBuffer: buffer.slice(0) })
    docxHtml.value = res.value
    docxWarnings.value = (res.messages || []).filter((m) => m.type === 'warning').length
    prog.finish('Pratinjau dokumen siap')
  } catch (e) {
    prog.reset()
    ui.toast('Gagal membaca .docx: ' + e.message, 'error')
  } finally {
    busy.value = false
  }
}

async function convertWordToPdfWasm() {
  if (!docxFile.value) return
  busy.value = true
  const t0 = performance.now()
  prog.start('Mengubah Word ke PDF…', 90)
  try {
    const r = await wasm.docxToPdf(docxFile.value.buffer, { page_size: docxPageSize.value, margin_mm: docxMargin.value })
    const blob = new Blob([r.bytes], { type: 'application/pdf' })
    const info = (await wasm.inspectPdf(r.bytes.buffer)).meta
    download(blob, `${baseName(docxFile.value.name)}.pdf`)
    const total = Math.round(performance.now() - t0)
    docxResult.value = { pages: info.page_count, size: blob.size, ms: total }
    prog.finish('PDF selesai dibuat!')
    ui.toast(`Word → PDF selesai (${info.page_count} hlm, ${fmtBytes(blob.size)}) dalam ${total} ms`, 'success')
    logJob(
      { module_type: 'word_to_pdf', file_count: 1, total_input_bytes: docxFile.value.size, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'pdf', input_bytes: docxFile.value.size, output_bytes: blob.size, page_count: info.page_count, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast('Gagal konversi Word ke PDF: ' + e.message, 'error')
  } finally {
    busy.value = false
  }
}

function printWordLayoutPdf() {
  if (!docxHtml.value) return
  const frame = document.createElement('iframe')
  frame.style.position = 'fixed'
  frame.style.right = '0'
  frame.style.bottom = '0'
  frame.style.width = '0'
  frame.style.height = '0'
  frame.style.border = '0'
  document.body.appendChild(frame)
  const doc = frame.contentDocument || frame.contentWindow.document
  const sizeCss = docxPageSize.value === 'a4_landscape' ? 'A4 landscape' : docxPageSize.value === 'f4' ? '210mm 330mm' : 'A4 portrait'
  doc.open()
  doc.write(`<!doctype html><html><head><title>${baseName(docxFile.value.name)}</title><style>
    @page { size: ${sizeCss}; margin: ${docxMargin.value}mm; }
    body { font-family: Arial, 'Segoe UI', Calibri, sans-serif; font-size: 10.5pt; line-height: 1.45; color: #1c1917; margin: 0; }
    h1 { font-size: 16pt; margin: 0 0 6pt; } h2 { font-size: 13pt; margin: 10pt 0 5pt; } h3 { font-size: 11.5pt; }
    p { margin: 0 0 6pt; } table { border-collapse: collapse; width: 100%; margin: 8pt 0; }
    td, th { border: 1px solid #d6d3d1; padding: 5pt 7pt; text-align: left; }
    img { max-width: 100%; height: auto; }
  </style></head><body>${docxHtml.value}</body></html>`)
  doc.close()
  frame.contentWindow.focus()
  setTimeout(() => {
    frame.contentWindow.print()
    setTimeout(() => frame.remove(), 2000)
  }, 150)
}

onBeforeUnmount(clearRendered)
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap gap-2">
      <button class="chip" :class="mode === 'pdf2word' ? 'chip-on' : 'chip-off'" @click="mode = 'pdf2word'">PDF → Word (.docx)</button>
      <button class="chip" :class="mode === 'word2pdf' ? 'chip-on' : 'chip-off'" @click="mode = 'word2pdf'">Word (.docx) → PDF</button>
      <button class="chip" :class="mode === 'pdf2img' ? 'chip-on' : 'chip-off'" @click="mode = 'pdf2img'">PDF → Gambar (JPG/PNG)</button>
    </div>

    <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />

    <!-- ==================== 1. PDF -> GAMBAR ==================== -->
    <section v-show="mode === 'pdf2img'" class="grid gap-5 lg:grid-cols-[330px_1fr]">
      <div class="card space-y-4">
        <div>
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Ubah PDF ke Gambar</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Simpan halaman PDF menjadi JPG atau PNG yang tajam.</p>
        </div>
        <div>
          <label class="label">Format gambar</label>
          <div class="flex gap-1.5">
            <button class="chip" :class="imgFormat === 'jpeg' ? 'chip-on' : 'chip-off'" @click="imgFormat = 'jpeg'">JPG (ringan)</button>
            <button class="chip" :class="imgFormat === 'png' ? 'chip-on' : 'chip-off'" @click="imgFormat = 'png'">PNG (tajam)</button>
          </div>
        </div>
        <div v-if="imgFormat === 'jpeg'">
          <label class="label">Kualitas JPG: {{ imgQuality }}%</label>
          <input v-model.number="imgQuality" type="range" min="50" max="98" class="w-full accent-teal-700" />
        </div>
        <div>
          <label class="label">Ketajaman (DPI)</label>
          <select v-model.number="imgDpi" class="input">
            <option :value="96">Ringan (96 DPI)</option>
            <option :value="150">Standar (150 DPI — Disarankan)</option>
            <option :value="220">Tajam (220 DPI)</option>
          </select>
        </div>
        <div>
          <label class="label">Halaman tertentu (opsional)</label>
          <input v-model="imgRange" class="input" placeholder="Kosong = semua (mis. 1-3, 5)" />
        </div>
        <button class="btn-primary w-full" :disabled="!imgPdf || busy" @click="convertPdfToImages">
          {{ busy ? 'Mengonversi…' : 'Ubah ke Gambar' }}
        </button>
        <button v-if="rendered.length" class="btn-ghost w-full" :disabled="busy" @click="downloadAllImgsZip">
          Unduh Semua ({{ rendered.length }} file .ZIP)
        </button>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept="application/pdf,.pdf"
          :multiple="false"
          :label="imgPdf ? `${imgPdf.name} (${imgPdf.count} halaman · ${fmtBytes(imgPdf.size)})` : 'Pilih 1 file PDF untuk diubah ke gambar'"
          hint="Klik gambar hasil untuk memperbesar sebelum mengunduh"
          :show-steps="!imgPdf"
          :steps="['1. Pilih PDF', '2. Pilih JPG/PNG', '3. Unduh satuan / ZIP']"
          @files="onImgPdf"
        />

        <ul v-if="rendered.length" class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
          <li v-for="r in rendered" :key="r.id" class="card p-2.5!">
            <div class="relative cursor-zoom-in" @click="zoomImg = r">
              <img :src="r.url" class="aspect-3/4 w-full rounded-xl bg-stone-100 object-contain dark:bg-stone-800" alt="" />
              <span class="absolute left-1.5 top-1.5 rounded-lg bg-teal-700 px-2 py-0.5 text-xs font-bold text-white">hal. {{ r.page }}</span>
            </div>
            <p class="mt-1.5 text-xs text-stone-500">{{ r.width }}×{{ r.height }} · {{ fmtBytes(r.size) }}</p>
            <button class="btn-ghost mt-1.5 w-full min-h-0! py-1.5! text-xs!" @click="downloadOneImg(r)">Unduh {{ r.ext.toUpperCase() }}</button>
          </li>
        </ul>
      </div>
    </section>

    <!-- ==================== 2. PDF -> WORD PRESISI LAYOUT ==================== -->
    <section v-show="mode === 'pdf2word'" class="grid gap-5 lg:grid-cols-[340px_1fr]">
      <div class="card space-y-4">
        <div>
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Ubah PDF ke Word (.docx)</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Mempertahankan tata letak, perataan, garis pemisah, dan gaya huruf.</p>
        </div>
        <p class="soft-note">
          Cocok untuk CV, surat, makalah, dan laporan. Perataan tengah, <b>tebal</b>, <i>miring</i>, garis bawah seksi, tab tanggal rata kanan, dan indentasi ikut terbawa.
        </p>
        <label class="flex items-start gap-2 text-xs text-stone-600 dark:text-stone-300">
          <input v-model="includeScanImages" type="checkbox" class="mt-0.5 accent-teal-700" />
          <span>Sisipkan gambar halaman otomatis bila halaman berupa scan foto</span>
        </label>
        <button class="btn-primary w-full" :disabled="!wordPdf || busy" @click="convertPdfToWord">
          {{ busy ? 'Menyusun .docx…' : 'Ubah ke Word (.docx)' }}
        </button>
        <button v-if="wordResult" class="btn-ghost w-full" @click="download(wordResult.blob, wordResult.outName)">
          Unduh Ulang {{ wordResult.outName }}
        </button>
        <div v-if="wordResult" class="rounded-xl bg-stone-100 p-3 text-xs text-stone-700 dark:bg-stone-800 dark:text-stone-200">
          <p class="font-semibold">Selesai ({{ fmtBytes(wordResult.size) }} · {{ wordResult.ms }} ms)</p>
          <p>{{ wordResult.textPages }} halaman teks dapat diedit<span v-if="wordResult.scanPages">, {{ wordResult.scanPages }} halaman scan</span>.</p>
        </div>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept="application/pdf,.pdf"
          :multiple="false"
          :label="wordPdf ? `${wordPdf.name} (${wordPdf.count} halaman · ${fmtBytes(wordPdf.size)})` : 'Pilih 1 file PDF untuk diubah ke Word (.docx)'"
          hint="Diproses 100% di perangkat Anda tanpa upload"
          :show-steps="!wordPdf"
          :steps="['1. Pilih file PDF', '2. Klik Ubah ke Word', '3. Cek pratinjau & buka di Word']"
          @files="onWordPdf"
        />

        <div v-if="wordResult?.previewPages?.length" class="card space-y-2.5">
          <div class="flex items-center justify-between text-xs text-stone-500">
            <span class="font-medium">Pratinjau Layout Hasil Word (.docx)</span>
            <span>{{ wordResult.previewPages.length }} halaman</span>
          </div>
          <div class="max-h-135 space-y-4 overflow-y-auto rounded-xl bg-stone-100 p-3 dark:bg-stone-950">
            <div
              v-for="(pg, pi) in wordResult.previewPages"
              :key="pi"
              class="mx-auto max-w-170 rounded-xl border border-stone-200 bg-white px-8 py-7 text-stone-900 shadow-xs"
            >
              <template v-for="(p, idx) in pg.paragraphs" :key="idx">
                <div
                  :style="{
                    textAlign: p.align === 'both' ? 'justify' : p.align,
                    paddingLeft: p.indent_left_pt ? p.indent_left_pt + 'px' : undefined,
                    marginTop: p.space_before_pt ? p.space_before_pt + 'px' : undefined,
                    marginBottom: (p.space_after_pt || 3) + 'px',
                    borderBottom: p.bottom_border ? `1.5px solid #${p.border_color || '1E293B'}` : undefined,
                    paddingBottom: p.bottom_border ? '4px' : undefined,
                  }"
                >
                  <div v-if="splitPreviewRuns(p).split" class="flex items-baseline justify-between gap-4">
                    <span>
                      <span
                        v-for="(r, ri) in splitPreviewRuns(p).left"
                        :key="ri"
                        :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                      >{{ r.text }}</span>
                    </span>
                    <span class="shrink-0">
                      <span
                        v-for="(r, ri) in splitPreviewRuns(p).right"
                        :key="ri"
                        :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                      >{{ r.text }}</span>
                    </span>
                  </div>
                  <template v-else>
                    <span
                      v-for="(r, ri) in splitPreviewRuns(p).runs"
                      :key="ri"
                      :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                    >{{ r.tab_before ? '    ' : '' }}{{ r.text }}</span>
                  </template>
                </div>
              </template>
              <p v-if="!pg.paragraphs.length && pg.image_index !== undefined" class="py-8 text-center text-xs text-stone-400">
                [Halaman {{ pi + 1 }}: gambar halaman scan disisipkan ke .docx]
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- ==================== 3. WORD -> PDF ==================== -->
    <section v-show="mode === 'word2pdf'" class="grid gap-5 lg:grid-cols-[340px_1fr]">
      <div class="card space-y-4">
        <div>
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">Ubah Word (.docx) ke PDF</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">Hasilkan PDF rapi siap kirim dengan teks yang bisa disalin.</p>
        </div>
        <div>
          <label class="label">Ukuran kertas</label>
          <select v-model="docxPageSize" class="input">
            <option value="a4_portrait">A4 Tegak (Portrait)</option>
            <option value="a4_landscape">A4 Mendatar (Landscape)</option>
            <option value="f4">F4 / Folio</option>
          </select>
        </div>
        <div>
          <label class="label">Batas tepi (margin): {{ docxMargin }} mm</label>
          <input v-model.number="docxMargin" type="range" min="10" max="30" class="w-full accent-teal-700" />
        </div>
        <button class="btn-primary w-full" :disabled="!docxFile || busy" @click="convertWordToPdfWasm">
          {{ busy ? 'Mengonversi…' : 'Unduh PDF Langsung' }}
        </button>
        <button class="btn-ghost w-full" :disabled="!docxHtml || busy" @click="printWordLayoutPdf">
          Cetak / Simpan PDF (Layout Browser)
        </button>
        <div v-if="docxResult" class="soft-note">
          PDF {{ docxResult.pages }} halaman ({{ fmtBytes(docxResult.size) }}) selesai dalam {{ docxResult.ms }} ms.
        </div>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          :multiple="false"
          :label="docxFile ? `${docxFile.name} (${fmtBytes(docxFile.size)})` : 'Pilih 1 file Word (.docx) ke sini'"
          hint="Pratinjau & konversi 100% di perangkat Anda"
          :show-steps="!docxFile"
          :steps="['1. Pilih file .docx', '2. Cek pratinjau isi', '3. Unduh PDF']"
          @files="onDocxFile"
        />

        <div v-if="docxHtml" class="card space-y-2">
          <div class="flex items-center justify-between text-xs text-stone-500">
            <span class="font-medium">Pratinjau isi dokumen</span>
            <span v-if="docxWarnings">{{ docxWarnings }} catatan format minor</span>
          </div>
          <div
            class="docx-preview max-h-120 overflow-y-auto rounded-xl border border-stone-200 bg-white p-6 text-sm leading-relaxed text-stone-800"
            v-html="docxHtml"
          />
        </div>
      </div>
    </section>

    <!-- Lightbox zoom gambar PDF -->
    <div v-if="zoomImg" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="zoomImg = null">
      <div class="max-h-[90vh] w-full max-w-3xl overflow-auto rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
        <div class="mb-2 flex items-center justify-between">
          <p class="text-sm font-semibold">Halaman {{ zoomImg.page }} · {{ zoomImg.width }}×{{ zoomImg.height }} · {{ fmtBytes(zoomImg.size) }}</p>
          <div class="flex gap-2">
            <button class="btn-primary min-h-0! py-1.5! text-xs!" @click="downloadOneImg(zoomImg)">Unduh</button>
            <button class="btn-ghost min-h-0! py-1.5! text-xs!" @click="zoomImg = null">Tutup</button>
          </div>
        </div>
        <img :src="zoomImg.url" class="mx-auto max-h-[75vh] rounded-xl" alt="" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.docx-preview :deep(h1) { font-size: 1.4rem; font-weight: 700; margin-bottom: 0.5rem; }
.docx-preview :deep(h2) { font-size: 1.15rem; font-weight: 700; margin: 0.75rem 0 0.4rem; }
.docx-preview :deep(p) { margin-bottom: 0.5rem; }
.docx-preview :deep(ul), .docx-preview :deep(ol) { padding-left: 1.25rem; margin-bottom: 0.5rem; list-style: revert; }
.docx-preview :deep(table) { width: 100%; border-collapse: collapse; margin: 0.75rem 0; font-size: 0.85rem; }
.docx-preview :deep(td), .docx-preview :deep(th) { border: 1px solid #d6d3d1; padding: 0.35rem 0.5rem; }
.docx-preview :deep(img) { max-width: 100%; height: auto; border-radius: 0.25rem; }
</style>
