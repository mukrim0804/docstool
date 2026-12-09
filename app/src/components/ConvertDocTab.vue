<script setup lang="ts">
import { ref, onBeforeUnmount } from 'vue'
import DropZone from './DropZone.vue'
import ProgressBar from './ProgressBar.vue'
import { wasm } from '../lib/wasmClient'
import { logJob, uid } from '../lib/db'
import { extractPageLayout } from '../lib/pdfLayout'
import { useProgress } from '../lib/useProgress'
import { useUi } from '../stores/app'
import { baseName, canvasToBlob, download, errorMessage, fmtBytes, isDocx, isPdf, parseRanges } from '../lib/files'
import { useI18n } from '../i18n'
import type {
  DocxImageBlock,
  DocxPageBlock,
  DocxPagePayload,
  DocxParagraphBlock,
  DocxPdfPageSize,
  DocxTextRun,
  ImageFormat,
  LoadedDocxFile,
  LoadedPdfDoc,
  RenderedPdfImage,
} from '../types/localdoc'

interface PreviewPage {
  blocks: DocxPageBlock[]
  isScan?: boolean
}

interface WordConversionResult {
  pages: number
  textPages: number
  scanPages: number
  tableCount: number
  figureCount: number
  size: number
  ms: number
  blob: Blob
  outName: string
  previewPages: PreviewPage[]
}

const { t } = useI18n()
const ui = useUi()
const mode = ref<'pdf2word' | 'word2pdf' | 'pdf2img'>('pdf2word')
const busy = ref<boolean>(false)
const prog = useProgress()

async function openPdfJs(buffer: ArrayBuffer) {
  const pdfjs = await import('pdfjs-dist')
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise
  return { doc, OPS: pdfjs.OPS }
}

// ======================= 1. PDF -> IMAGES =======================
const imgPdf = ref<LoadedPdfDoc | null>(null)
const imgFormat = ref<ImageFormat>('jpeg')
const imgQuality = ref<number>(88)
const imgDpi = ref<number>(150)
const imgRange = ref<string>('')
const rendered = ref<RenderedPdfImage[]>([])
const zoomImg = ref<RenderedPdfImage | null>(null)

function clearRendered(): void {
  rendered.value.forEach((r) => URL.revokeObjectURL(r.url))
  rendered.value = []
}

async function onImgPdf(list: File[]): Promise<void> {
  const f = list.find(isPdf)
  if (!f) {
    ui.toast(t('common.selectPdfOnly'), 'error')
    return
  }
  const buffer = await f.arrayBuffer()
  try {
    const meta = (await wasm.inspectPdf(buffer)).meta
    if (meta.is_encrypted) {
      ui.toast(t('common.pdfEncrypted'), 'error')
      return
    }
    clearRendered()
    imgPdf.value = { name: f.name, size: f.size, buffer, count: meta.page_count }
  } catch (e) {
    ui.toast(errorMessage(e), 'error')
  }
}

async function convertPdfToImages(): Promise<void> {
  if (!imgPdf.value) return
  let pages = Array.from({ length: imgPdf.value.count }, (_, i) => i + 1)
  if (imgRange.value.trim()) {
    const parsed = parseRanges(imgRange.value, imgPdf.value.count)
    if (!parsed || !parsed.length) {
      ui.toast(t('common.invalidRange'), 'error')
      return
    }
    pages = parsed
  }

  clearRendered()
  busy.value = true
  const t0 = performance.now()
  prog.start(t('convert.imgProgLoad', { count: pages.length }))

  try {
    const { doc } = await openPdfJs(imgPdf.value.buffer)
    const scale = imgDpi.value / 72
    const mime = imgFormat.value === 'png' ? 'image/png' : 'image/jpeg'
    const ext: 'jpg' | 'png' = imgFormat.value === 'png' ? 'png' : 'jpg'
    let totalOut = 0

    for (let idx = 0; idx < pages.length; idx++) {
      const pn = pages[idx]
      prog.set(5 + ((idx + 0.3) / pages.length) * 90, t('convert.imgProgPage', { page: pn, cur: idx + 1, total: pages.length }))
      const page = await doc.getPage(pn)
      const vp = page.getViewport({ scale })
      const c = document.createElement('canvas')
      c.width = Math.ceil(vp.width)
      c.height = Math.ceil(vp.height)
      const ctx = c.getContext('2d')
      if (!ctx) throw new Error(t('common.canvasError'))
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
      prog.set(5 + ((idx + 1) / pages.length) * 90, t('convert.imgProgPageDone', { page: pn, cur: idx + 1, total: pages.length }))
    }
    await doc.destroy()

    const total = Math.round(performance.now() - t0)
    prog.finish(t('convert.imgProgDone', { count: rendered.value.length }))
    ui.toast(t('convert.imgToastDone', { count: rendered.value.length, ext: ext.toUpperCase(), ms: total }), 'success')
    void logJob(
      { module_type: 'pdf_to_img', file_count: rendered.value.length, total_input_bytes: imgPdf.value.size, total_output_bytes: totalOut, saved_percent: 0, duration_ms: total },
      [{ file_extension: ext, input_bytes: imgPdf.value.size, output_bytes: totalOut, page_count: rendered.value.length, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(t('convert.imgFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    busy.value = false
  }
}

function downloadOneImg(it: RenderedPdfImage): void {
  if (!imgPdf.value) return
  download(it.blob, `${baseName(imgPdf.value.name)}-page-${String(it.page).padStart(2, '0')}.${it.ext}`)
}

async function downloadAllImgsZip(): Promise<void> {
  if (!rendered.value.length || !imgPdf.value) return
  busy.value = true
  prog.start(t('common.zipPreparing'), 88)
  try {
    const pdfName = imgPdf.value.name
    const names = rendered.value.map((r) => `${baseName(pdfName)}-page-${String(r.page).padStart(2, '0')}.${r.ext}`)
    const buffers = await Promise.all(rendered.value.map((r) => r.blob.arrayBuffer()))
    const z = await wasm.zip(names, buffers)
    download(z.bytes, `${baseName(pdfName)}-${t('convert.imgZipSuffix')}.zip`, 'application/zip')
    prog.finish(t('common.zipReady'))
  } catch (e) {
    prog.reset()
    ui.toast(t('common.zipFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    busy.value = false
  }
}

// ======================= 2. PDF -> WORD (.DOCX) LAYOUT PRECISION =======================
const wordPdf = ref<LoadedPdfDoc | null>(null)
const includeScanImages = ref<boolean>(true)
const includeFigures = ref<boolean>(true)
const wordResult = ref<WordConversionResult | null>(null)
const figurePreviewUrls: string[] = []

function clearFigureUrls(): void {
  while (figurePreviewUrls.length) {
    const u = figurePreviewUrls.pop()
    if (u) URL.revokeObjectURL(u)
  }
}

/** Check if a cropped canvas region actually has non-white visual content (avoids empty whitespace boxes). */
function hasVisualContent(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
  const data = ctx.getImageData(0, 0, w, h).data
  let nonWhite = 0
  const step = Math.max(4, Math.floor((w * h) / 4000) * 4)
  let sampled = 0
  for (let i = 0; i < data.length; i += step) {
    sampled++
    if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) nonWhite++
  }
  return sampled > 0 && nonWhite / sampled >= 0.008
}

async function onWordPdf(list: File[]): Promise<void> {
  const f = list.find(isPdf)
  if (!f) {
    ui.toast(t('common.selectPdfOnly'), 'error')
    return
  }
  const buffer = await f.arrayBuffer()
  try {
    const meta = (await wasm.inspectPdf(buffer)).meta
    if (meta.is_encrypted) {
      ui.toast(t('common.pdfEncrypted'), 'error')
      return
    }
    clearFigureUrls()
    wordPdf.value = { name: f.name, size: f.size, buffer, count: meta.page_count }
    wordResult.value = null
  } catch (e) {
    ui.toast(errorMessage(e), 'error')
  }
}

async function convertPdfToWord(): Promise<void> {
  if (!wordPdf.value) return
  clearFigureUrls()
  busy.value = true
  wordResult.value = null
  const t0 = performance.now()
  prog.start(t('convert.wordProgStart'))

  try {
    const { doc, OPS } = await openPdfJs(wordPdf.value.buffer)
    const count = doc.numPages
    const pagesForWasm: DocxPagePayload[] = []
    const previewPages: PreviewPage[] = []
    const imageBuffers: ArrayBuffer[] = []
    let textPages = 0
    let scanPages = 0
    let tableCount = 0
    let figureCount = 0

    for (let n = 1; n <= count; n++) {
      prog.set(5 + ((n - 0.5) / count) * 75, t('convert.wordProgAnalyze', { cur: n, total: count }))
      const page = await doc.getPage(n)
      const layout = await extractPageLayout(page, OPS)

      if (layout.charCount >= 12) {
        textPages++
        let blocks: DocxPageBlock[] = [...layout.blocks]
        tableCount += blocks.filter((b) => b.kind === 'table').length

        // Crop embedded figures / vector charts (e.g. above "Gambar X.") at exact vertical positions
        if (includeFigures.value && layout.figureBoxes?.length) {
          const scale = 2.0
          const vp = page.getViewport({ scale })
          const fullCanvas = document.createElement('canvas')
          fullCanvas.width = Math.ceil(vp.width)
          fullCanvas.height = Math.ceil(vp.height)
          const fctx = fullCanvas.getContext('2d')
          if (!fctx) throw new Error(t('common.canvasError'))
          fctx.fillStyle = '#ffffff'
          fctx.fillRect(0, 0, fullCanvas.width, fullCanvas.height)
          await page.render({ canvasContext: fctx, viewport: vp }).promise

          const figBlocks: DocxImageBlock[] = []
          for (const box of layout.figureBoxes) {
            const sx = Math.max(0, Math.floor(box.x1 * scale))
            const sy = Math.max(0, Math.floor((layout.height_pt - box.y2) * scale))
            const sw = Math.min(fullCanvas.width - sx, Math.ceil(box.width * scale))
            const sh = Math.min(fullCanvas.height - sy, Math.ceil(box.height * scale))
            if (sw < 30 || sh < 24) continue
            const crop = document.createElement('canvas')
            crop.width = sw
            crop.height = sh
            const cctx = crop.getContext('2d')
            if (!cctx) continue
            cctx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh)
            if (!hasVisualContent(cctx, sw, sh)) continue

            const blob = await canvasToBlob(crop, 'image/jpeg', 0.9)
            const idx = imageBuffers.length
            imageBuffers.push(await blob.arrayBuffer())
            const previewUrl = URL.createObjectURL(blob)
            figurePreviewUrls.push(previewUrl)
            figureCount++
            figBlocks.push({
              kind: 'image',
              image_index: idx,
              width_pt: +box.width.toFixed(1),
              height_pt: +box.height.toFixed(1),
              align: 'center',
              _yTop: box.y2,
              _yBot: box.y1,
              _previewUrl: previewUrl,
            })
          }

          if (figBlocks.length) {
            blocks = [...blocks, ...figBlocks].sort((a, b) => (b._yTop ?? 0) - (a._yTop ?? 0))
          }
        }

        const wasmBlocks: DocxPagePayload['blocks'] = blocks.map((blk) => {
          if (blk.kind === 'image') {
            const { _yTop, _yBot, _previewUrl, ...clean } = blk
            void _yTop
            void _yBot
            void _previewUrl
            return clean
          }
          const { _yTop, _yBot, ...clean } = blk
          void _yTop
          void _yBot
          return clean
        })
        pagesForWasm.push({
          width_pt: layout.width_pt,
          height_pt: layout.height_pt,
          margin_left_pt: layout.margin_left_pt,
          margin_right_pt: layout.margin_right_pt,
          margin_top_pt: layout.margin_top_pt,
          margin_bottom_pt: layout.margin_bottom_pt,
          blocks: wasmBlocks,
        })
        previewPages.push({ blocks })
      } else {
        scanPages++
        const base: DocxPagePayload = {
          width_pt: layout.width_pt,
          height_pt: layout.height_pt,
          margin_left_pt: layout.margin_left_pt,
          margin_right_pt: layout.margin_right_pt,
          margin_top_pt: layout.margin_top_pt,
          margin_bottom_pt: layout.margin_bottom_pt,
          blocks: [],
        }
        if (includeScanImages.value) {
          const vp = page.getViewport({ scale: 1.6 })
          const c = document.createElement('canvas')
          c.width = Math.ceil(vp.width)
          c.height = Math.ceil(vp.height)
          const ctx = c.getContext('2d')
          if (!ctx) throw new Error(t('common.canvasError'))
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, c.width, c.height)
          await page.render({ canvasContext: ctx, viewport: vp }).promise
          const blob = await canvasToBlob(c, 'image/jpeg', 0.85)
          const idx = imageBuffers.length
          imageBuffers.push(await blob.arrayBuffer())
          pagesForWasm.push({ ...base, image_index: idx, image_width: c.width, image_height: c.height })
          previewPages.push({ blocks: [], isScan: true })
        } else {
          pagesForWasm.push(base)
          previewPages.push({ blocks: [] })
        }
      }
      page.cleanup()
      prog.set(5 + (n / count) * 75, t('convert.wordProgAnalyzed', { cur: n, total: count }))
    }
    await doc.destroy()

    prog.phase(82, 96, t('convert.wordProgBuild'))
    const r = await wasm.buildDocx({ pages: pagesForWasm }, imageBuffers)
    const blob = new Blob([r.bytes.slice()], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    const outName = `${baseName(wordPdf.value.name)}.docx`
    download(blob, outName)

    const total = Math.round(performance.now() - t0)
    wordResult.value = { pages: count, textPages, scanPages, tableCount, figureCount, size: blob.size, ms: total, blob, outName, previewPages }
    prog.finish(t('convert.wordProgDone'))
    ui.toast(t('convert.wordToastDone', { pages: count, tables: tableCount, size: fmtBytes(blob.size), ms: total }), 'success')
    void logJob(
      { module_type: 'pdf_to_word', file_count: 1, total_input_bytes: wordPdf.value.size, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'docx', input_bytes: wordPdf.value.size, output_bytes: blob.size, page_count: count, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(t('convert.wordFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    busy.value = false
  }
}

function splitPreviewRuns(
  p: DocxParagraphBlock,
): { split: true; left: DocxTextRun[]; right: DocxTextRun[]; runs?: never } | { split: false; runs: DocxTextRun[]; left?: never; right?: never } {
  const tabIdx = p.runs?.findIndex((r) => r.tab_before) ?? -1
  if (tabIdx > 0 && p.tabs?.some((tab) => tab.align === 'right')) {
    return { split: true, left: p.runs.slice(0, tabIdx), right: p.runs.slice(tabIdx) }
  }
  return { split: false, runs: p.runs || [] }
}

// ======================= 3. WORD (.DOCX) -> PDF =======================
const docxFile = ref<LoadedDocxFile | null>(null)
const docxHtml = ref<string>('')
const docxWarnings = ref<number>(0)
const docxPageSize = ref<DocxPdfPageSize>('a4_portrait')
const docxMargin = ref<number>(18)
const docxResult = ref<{ pages: number; size: number; ms: number } | null>(null)

async function onDocxFile(list: File[]): Promise<void> {
  const f = list.find(isDocx)
  if (!f) {
    ui.toast(t('convert.w2pSelectDocx'), 'error')
    return
  }
  busy.value = true
  docxHtml.value = ''
  docxResult.value = null
  prog.start(t('convert.w2pProgRead'), 85)
  try {
    const buffer = await f.arrayBuffer()
    docxFile.value = { name: f.name, size: f.size, buffer }
    const mammoth = await import('mammoth')
    const res = await mammoth.convertToHtml({ arrayBuffer: buffer.slice(0) })
    docxHtml.value = res.value
    docxWarnings.value = (res.messages || []).filter((m) => m.type === 'warning').length
    prog.finish(t('convert.w2pProgReadDone'))
  } catch (e) {
    prog.reset()
    ui.toast(t('convert.w2pReadFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    busy.value = false
  }
}

async function convertWordToPdfWasm(): Promise<void> {
  if (!docxFile.value) return
  busy.value = true
  const t0 = performance.now()
  prog.start(t('convert.w2pProgConvert'), 90)
  try {
    const r = await wasm.docxToPdf(docxFile.value.buffer, { page_size: docxPageSize.value, margin_mm: docxMargin.value })
    const pdfBytes = r.bytes.slice()
    const blob = new Blob([pdfBytes], { type: 'application/pdf' })
    const info = (await wasm.inspectPdf(pdfBytes.buffer)).meta
    download(blob, `${baseName(docxFile.value.name)}.pdf`)
    const total = Math.round(performance.now() - t0)
    docxResult.value = { pages: info.page_count, size: blob.size, ms: total }
    prog.finish(t('convert.w2pProgDone'))
    ui.toast(t('convert.w2pToastDone', { pages: info.page_count, size: fmtBytes(blob.size), ms: total }), 'success')
    void logJob(
      { module_type: 'word_to_pdf', file_count: 1, total_input_bytes: docxFile.value.size, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'pdf', input_bytes: docxFile.value.size, output_bytes: blob.size, page_count: info.page_count, exif_stripped: true, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(t('convert.w2pFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    busy.value = false
  }
}

function printWordLayoutPdf(): void {
  if (!docxHtml.value || !docxFile.value) return
  const frame = document.createElement('iframe')
  frame.style.position = 'fixed'
  frame.style.right = '0'
  frame.style.bottom = '0'
  frame.style.width = '0'
  frame.style.height = '0'
  frame.style.border = '0'
  document.body.appendChild(frame)
  const doc = frame.contentDocument || frame.contentWindow?.document
  if (!doc || !frame.contentWindow) {
    frame.remove()
    return
  }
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
    frame.contentWindow?.print()
    setTimeout(() => frame.remove(), 2000)
  }, 150)
}

onBeforeUnmount(() => {
  clearRendered()
  clearFigureUrls()
})
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap gap-2">
      <button class="chip" :class="mode === 'pdf2word' ? 'chip-on' : 'chip-off'" @click="mode = 'pdf2word'">{{ t('convert.modePdf2Word') }}</button>
      <button class="chip" :class="mode === 'word2pdf' ? 'chip-on' : 'chip-off'" @click="mode = 'word2pdf'">{{ t('convert.modeWord2Pdf') }}</button>
      <button class="chip" :class="mode === 'pdf2img' ? 'chip-on' : 'chip-off'" @click="mode = 'pdf2img'">{{ t('convert.modePdf2Img') }}</button>
    </div>

    <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />

    <!-- ==================== 1. PDF -> IMAGES ==================== -->
    <section v-show="mode === 'pdf2img'" class="grid gap-5 lg:grid-cols-[330px_1fr]">
      <div class="card space-y-4">
        <div>
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('convert.imgTitle') }}</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('convert.imgSubtitle') }}</p>
        </div>
        <div>
          <label class="label">{{ t('convert.imgFormatLabel') }}</label>
          <div class="flex gap-1.5">
            <button class="chip" :class="imgFormat === 'jpeg' ? 'chip-on' : 'chip-off'" @click="imgFormat = 'jpeg'">{{ t('convert.imgJpg') }}</button>
            <button class="chip" :class="imgFormat === 'png' ? 'chip-on' : 'chip-off'" @click="imgFormat = 'png'">{{ t('convert.imgPng') }}</button>
          </div>
        </div>
        <div v-if="imgFormat === 'jpeg'">
          <label class="label">{{ t('convert.imgQualityLabel', { q: imgQuality }) }}</label>
          <input v-model.number="imgQuality" type="range" min="50" max="98" class="w-full accent-teal-700" />
        </div>
        <div>
          <label class="label">{{ t('convert.imgDpiLabel') }}</label>
          <select v-model.number="imgDpi" class="input">
            <option :value="96">{{ t('convert.dpi96') }}</option>
            <option :value="150">{{ t('convert.dpi150') }}</option>
            <option :value="220">{{ t('convert.dpi220') }}</option>
          </select>
        </div>
        <div>
          <label class="label">{{ t('convert.imgRangeLabel') }}</label>
          <input v-model="imgRange" class="input" :placeholder="t('convert.imgRangePlaceholder')" />
        </div>
        <button class="btn-primary w-full" :disabled="!imgPdf || busy" @click="convertPdfToImages">
          {{ busy ? t('convert.convertingBtn') : t('convert.convertImgBtn') }}
        </button>
        <button v-if="rendered.length" class="btn-ghost w-full" :disabled="busy" @click="downloadAllImgsZip">
          {{ t('convert.downloadAllImgZip', { count: rendered.length }) }}
        </button>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept="application/pdf,.pdf"
          :multiple="false"
          :label="imgPdf ? t('convert.imgDropLoaded', { name: imgPdf.name, count: imgPdf.count, size: fmtBytes(imgPdf.size) }) : t('convert.imgDropEmpty')"
          :hint="t('convert.imgDropHint')"
          :show-steps="!imgPdf"
          :steps="[t('convert.imgStep1'), t('convert.imgStep2'), t('convert.imgStep3')]"
          @files="onImgPdf"
        />

        <ul v-if="rendered.length" class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
          <li v-for="r in rendered" :key="r.id" class="card p-2.5!">
            <div class="relative cursor-zoom-in" @click="zoomImg = r">
              <img :src="r.url" class="aspect-3/4 w-full rounded-xl bg-stone-100 object-contain dark:bg-stone-800" alt="" />
              <span class="absolute left-1.5 top-1.5 rounded-lg bg-teal-700 px-2 py-0.5 text-xs font-bold text-white">{{ t('common.pageShort') }} {{ r.page }}</span>
            </div>
            <p class="mt-1.5 text-xs text-stone-500">{{ r.width }}×{{ r.height }} · {{ fmtBytes(r.size) }}</p>
            <button class="btn-ghost mt-1.5 w-full min-h-0! py-1.5! text-xs!" @click="downloadOneImg(r)">{{ t('convert.downloadExt', { ext: r.ext.toUpperCase() }) }}</button>
          </li>
        </ul>
      </div>
    </section>

    <!-- ==================== 2. PDF -> WORD LAYOUT PRECISION ==================== -->
    <section v-show="mode === 'pdf2word'" class="grid gap-5 lg:grid-cols-[340px_1fr]">
      <div class="card space-y-4">
        <div>
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('convert.wordTitle') }}</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('convert.wordSubtitle') }}</p>
        </div>
        <p class="soft-note">
          {{ t('convert.wordNoteBefore') }}<b>{{ t('convert.wordNoteBold') }}</b>{{ t('convert.wordNoteAfter') }}
        </p>
        <label class="flex items-start gap-2 text-xs text-stone-600 dark:text-stone-300">
          <input v-model="includeFigures" type="checkbox" class="mt-0.5 accent-teal-700" />
          <span>{{ t('convert.extractFigures') }}</span>
        </label>
        <label class="flex items-start gap-2 text-xs text-stone-600 dark:text-stone-300">
          <input v-model="includeScanImages" type="checkbox" class="mt-0.5 accent-teal-700" />
          <span>{{ t('convert.includeScans') }}</span>
        </label>
        <button class="btn-primary w-full" :disabled="!wordPdf || busy" @click="convertPdfToWord">
          {{ busy ? t('convert.wordBuildingBtn') : t('convert.wordConvertBtn') }}
        </button>
        <button v-if="wordResult" class="btn-ghost w-full" @click="download(wordResult.blob, wordResult.outName)">
          {{ t('convert.wordRedownload', { name: wordResult.outName }) }}
        </button>
        <div v-if="wordResult" class="rounded-xl bg-stone-100 p-3 text-xs text-stone-700 dark:bg-stone-800 dark:text-stone-200">
          <p class="font-semibold">{{ t('convert.wordResultDone', { size: fmtBytes(wordResult.size), ms: wordResult.ms }) }}</p>
          <p>
            {{ t('convert.wordTextPages', { count: wordResult.textPages }) }}<span v-if="wordResult.tableCount"> · {{ t('convert.wordTables', { count: wordResult.tableCount }) }}</span><span v-if="wordResult.figureCount"> · {{ t('convert.wordFigures', { count: wordResult.figureCount }) }}</span><span v-if="wordResult.scanPages"> · {{ t('convert.wordScans', { count: wordResult.scanPages }) }}</span>.
          </p>
        </div>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept="application/pdf,.pdf"
          :multiple="false"
          :label="wordPdf ? t('convert.imgDropLoaded', { name: wordPdf.name, count: wordPdf.count, size: fmtBytes(wordPdf.size) }) : t('convert.wordDropEmpty')"
          :hint="t('convert.wordDropHint')"
          :show-steps="!wordPdf"
          :steps="[t('convert.wordStep1'), t('convert.wordStep2'), t('convert.wordStep3')]"
          @files="onWordPdf"
        />

        <div v-if="wordResult?.previewPages?.length" class="card space-y-2.5">
          <div class="flex items-center justify-between text-xs text-stone-500">
            <span class="font-medium">{{ t('convert.wordPreviewTitle') }}</span>
            <span>{{ t('convert.wordPreviewPages', { count: wordResult.previewPages.length }) }}</span>
          </div>
          <div class="max-h-135 space-y-4 overflow-y-auto rounded-xl bg-stone-100 p-3 dark:bg-stone-950">
            <div
              v-for="(pg, pi) in wordResult.previewPages"
              :key="pi"
              class="mx-auto max-w-170 rounded-xl border border-stone-200 bg-white px-8 py-7 text-stone-900 shadow-xs"
            >
              <template v-for="(blk, idx) in pg.blocks" :key="idx">
                <!-- Real Table Preview -->
                <div v-if="blk.kind === 'table'" class="my-3 overflow-x-auto">
                  <table class="mx-auto border-collapse text-xs" :class="blk.align === 'center' ? 'mx-auto' : 'w-full'">
                    <tbody>
                      <tr v-for="(row, ri) in blk.rows" :key="ri" :class="ri === 0 ? 'bg-slate-100 font-bold' : ''">
                        <td
                          v-for="(cell, ci) in row"
                          :key="ci"
                          class="border border-slate-300 px-3 py-1.5"
                          :style="{ textAlign: cell.align || 'left' }"
                        >
                          {{ cell.text }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <!-- Inline Figure Preview -->
                <div v-else-if="blk.kind === 'image' && blk._previewUrl" class="my-3 flex justify-center">
                  <img :src="blk._previewUrl" class="max-h-72 rounded border border-stone-200" :alt="t('convert.wordFigureAlt')" />
                </div>
                <!-- Paragraph Preview -->
                <div
                  v-else-if="blk.kind === 'paragraph'"
                  :style="{
                    textAlign: blk.align === 'both' ? 'justify' : blk.align,
                    paddingLeft: blk.indent_left_pt ? blk.indent_left_pt + 'px' : undefined,
                    marginTop: blk.space_before_pt ? blk.space_before_pt + 'px' : undefined,
                    marginBottom: (blk.space_after_pt || 3) + 'px',
                    borderBottom: blk.bottom_border ? `1.5px solid #${blk.border_color || '1E293B'}` : undefined,
                    paddingBottom: blk.bottom_border ? '4px' : undefined,
                  }"
                >
                  <div v-if="splitPreviewRuns(blk).split" class="flex items-baseline justify-between gap-4">
                    <span>
                      <span
                        v-for="(r, ri) in splitPreviewRuns(blk).left"
                        :key="ri"
                        :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                      >{{ r.text }}</span>
                    </span>
                    <span class="shrink-0">
                      <span
                        v-for="(r, ri) in splitPreviewRuns(blk).right"
                        :key="ri"
                        :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                      >{{ r.text }}</span>
                    </span>
                  </div>
                  <template v-else>
                    <span
                      v-for="(r, ri) in splitPreviewRuns(blk).runs"
                      :key="ri"
                      :style="{ fontWeight: r.bold ? 700 : 400, fontStyle: r.italic ? 'italic' : 'normal', fontSize: Math.max(10, (r.size_pt || 10.5) * 1.15) + 'px' }"
                    >{{ r.tab_before ? '    ' : '' }}{{ r.text }}</span>
                  </template>
                </div>
              </template>
              <p v-if="!pg.blocks?.length && pg.isScan" class="py-8 text-center text-xs text-stone-400">
                {{ t('convert.wordScanPlaceholder', { page: pi + 1 }) }}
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
          <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('convert.w2pTitle') }}</h2>
          <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('convert.w2pSubtitle') }}</p>
        </div>
        <div>
          <label class="label">{{ t('imageToPdf.pageSize') }}</label>
          <select v-model="docxPageSize" class="input">
            <option value="a4_portrait">{{ t('imageToPdf.sizeA4Portrait') }}</option>
            <option value="a4_landscape">{{ t('imageToPdf.sizeA4Landscape') }}</option>
            <option value="f4">{{ t('imageToPdf.sizeF4') }}</option>
          </select>
        </div>
        <div>
          <label class="label">{{ t('convert.w2pMarginLabel', { mm: docxMargin }) }}</label>
          <input v-model.number="docxMargin" type="range" min="10" max="30" class="w-full accent-teal-700" />
        </div>
        <button class="btn-primary w-full" :disabled="!docxFile || busy" @click="convertWordToPdfWasm">
          {{ busy ? t('convert.convertingBtn') : t('convert.w2pDirectBtn') }}
        </button>
        <button class="btn-ghost w-full" :disabled="!docxHtml || busy" @click="printWordLayoutPdf">
          {{ t('convert.w2pPrintBtn') }}
        </button>
        <div v-if="docxResult" class="soft-note">
          {{ t('convert.w2pResultNote', { pages: docxResult.pages, size: fmtBytes(docxResult.size), ms: docxResult.ms }) }}
        </div>
      </div>

      <div class="space-y-3.5">
        <DropZone
          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          :multiple="false"
          :label="docxFile ? `${docxFile.name} (${fmtBytes(docxFile.size)})` : t('convert.w2pDropEmpty')"
          :hint="t('convert.w2pDropHint')"
          :show-steps="!docxFile"
          :steps="[t('convert.w2pStep1'), t('convert.w2pStep2'), t('convert.w2pStep3')]"
          @files="onDocxFile"
        />

        <div v-if="docxHtml" class="card space-y-2">
          <div class="flex items-center justify-between text-xs text-stone-500">
            <span class="font-medium">{{ t('convert.w2pPreviewTitle') }}</span>
            <span v-if="docxWarnings">{{ t('convert.w2pMinorWarnings', { count: docxWarnings }) }}</span>
          </div>
          <div
            class="docx-preview max-h-120 overflow-y-auto rounded-xl border border-stone-200 bg-white p-6 text-sm leading-relaxed text-stone-800"
            v-html="docxHtml"
          />
        </div>
      </div>
    </section>

    <!-- PDF image zoom lightbox -->
    <div v-if="zoomImg" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="zoomImg = null">
      <div class="max-h-[90vh] w-full max-w-3xl overflow-auto rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
        <div class="mb-2 flex items-center justify-between">
          <p class="text-sm font-semibold">{{ t('convert.zoomHeader', { page: zoomImg.page, w: zoomImg.width, h: zoomImg.height, size: fmtBytes(zoomImg.size) }) }}</p>
          <div class="flex gap-2">
            <button class="btn-primary min-h-0! py-1.5! text-xs!" @click="downloadOneImg(zoomImg)">{{ t('common.download') }}</button>
            <button class="btn-ghost min-h-0! py-1.5! text-xs!" @click="zoomImg = null">{{ t('common.close') }}</button>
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
