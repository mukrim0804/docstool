<script setup lang="ts">
import { ref, computed, onBeforeUnmount } from 'vue'
import DropZone from './DropZone.vue'
import ProgressBar from './ProgressBar.vue'
import { wasm } from '../lib/wasmClient'
import { logJob, uid } from '../lib/db'
import { useProgress } from '../lib/useProgress'
import { useUi } from '../stores/app'
import { baseName, download, errorMessage, fmtBytes, isPdf, parseRanges } from '../lib/files'
import { useI18n } from '../i18n'
import type { LoadedPdfDoc, PdfInspectMeta, PdfMergeFile, PdfPageItem, PdfTransformStep } from '../types/localdoc'

const { t } = useI18n()
const ui = useUi()
const mode = ref<'merge' | 'pages'>('merge')
const busy = ref<boolean>(false)
const prog = useProgress()

async function inspect(buffer: ArrayBuffer): Promise<PdfInspectMeta> {
  const r = await wasm.inspectPdf(buffer)
  return r.meta
}
async function renderThumbs(buffer: ArrayBuffer, count: number, onThumb: (n: number, url: string) => void): Promise<void> {
  const pdfjs = await import('pdfjs-dist')
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  const pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise
  for (let n = 1; n <= count; n++) {
    const page = await pdfDoc.getPage(n)
    const vp = page.getViewport({ scale: 0.35 })
    const c = document.createElement('canvas')
    c.width = Math.ceil(vp.width)
    c.height = Math.ceil(vp.height)
    const ctx = c.getContext('2d')
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: vp }).promise
      onThumb(n, c.toDataURL('image/jpeg', 0.7))
    }
    page.cleanup()
  }
  await pdfDoc.destroy()
}
const dragFrom = ref<number>(-1)
const dragOver = ref<number>(-1)
function reorder<T>(list: T[], to: number): void {
  const from = dragFrom.value
  dragFrom.value = dragOver.value = -1
  if (from < 0 || from === to) return
  const [x] = list.splice(from, 1)
  list.splice(to, 0, x)
}
function moveItem<T>(list: T[], i: number, d: number): void {
  const j = i + d
  if (j < 0 || j >= list.length) return
  const [x] = list.splice(i, 1)
  list.splice(j, 0, x)
}

// ---------- MERGE ----------
const files = ref<PdfMergeFile[]>([])
async function onMergeFiles(list: File[]): Promise<void> {
  const pdfs = list.filter(isPdf)
  if (pdfs.length < list.length) ui.toast(t('managePdf.onlyPdfAccepted'), 'error')
  for (const f of pdfs) {
    if (files.value.length >= 15) {
      ui.toast(t('managePdf.max15Pdfs'), 'error')
      break
    }
    const item: PdfMergeFile = { id: uid(), name: f.name, size: f.size, buffer: await f.arrayBuffer(), pages: 0, error: '' }
    try {
      const meta = await inspect(item.buffer)
      if (meta.is_encrypted) item.error = t('common.pdfEncrypted')
      else item.pages = meta.page_count
    } catch (e) {
      item.error = errorMessage(e)
    }
    files.value.push(item)
  }
}
const mergeOk = computed<boolean>(() => files.value.length >= 2 && files.value.every((f) => !f.error))
async function merge(): Promise<void> {
  busy.value = true
  const t0 = performance.now()
  prog.start(t('managePdf.progMerging', { count: files.value.length }), 92)
  try {
    const r = await wasm.mergePdfs(files.value.map((f) => f.buffer.slice(0)))
    const blob = new Blob([r.bytes.slice()], { type: 'application/pdf' })
    download(blob, t('managePdf.mergedFilename'))
    const total = Math.round(performance.now() - t0)
    const inB = files.value.reduce((s, f) => s + f.size, 0)
    const totalPages = files.value.reduce((s, f) => s + f.pages, 0)
    prog.finish(t('managePdf.progMerged', { count: files.value.length }))
    ui.toast(t('managePdf.toastMerged', { count: files.value.length, pages: totalPages, size: fmtBytes(blob.size), ms: total }), 'success')
    void logJob(
      { module_type: 'pdf_merge', file_count: files.value.length, total_input_bytes: inB, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'pdf', input_bytes: inB, output_bytes: blob.size, page_count: totalPages, exif_stripped: false, duration_ms: r.ms }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(errorMessage(e), 'error')
  } finally {
    busy.value = false
  }
}

// ---------- PAGES ----------
const doc = ref<LoadedPdfDoc | null>(null)
const pages = ref<PdfPageItem[]>([])
const rangeText = ref<string>('')
const loadingThumbs = ref<boolean>(false)
const zoomPage = ref<{ src: number; rotate: number; url: string } | null>(null)

async function openZoom(p: PdfPageItem): Promise<void> {
  if (!doc.value) return
  zoomPage.value = { src: p.src, rotate: p.rotate, url: p.thumb }
  try {
    const pdfjs = await import('pdfjs-dist')
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
    const d = await pdfjs.getDocument({ data: new Uint8Array(doc.value.buffer.slice(0)) }).promise
    const page = await d.getPage(p.src)
    const vp = page.getViewport({ scale: 1.5 })
    const c = document.createElement('canvas')
    c.width = Math.ceil(vp.width)
    c.height = Math.ceil(vp.height)
    const ctx = c.getContext('2d')
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: vp }).promise
      if (zoomPage.value?.src === p.src) zoomPage.value.url = c.toDataURL('image/jpeg', 0.88)
    }
    page.cleanup()
    await d.destroy()
  } catch {}
}
function rotateAll(deg: number): void {
  pages.value.forEach((p) => (p.rotate = (p.rotate + deg + 360) % 360))
}

async function onPagesFile(list: File[]): Promise<void> {
  const f = list.find(isPdf)
  if (!f) {
    ui.toast(t('common.selectPdfOnly'), 'error')
    return
  }
  const buffer = await f.arrayBuffer()
  try {
    const meta = await inspect(buffer)
    if (meta.is_encrypted) {
      ui.toast(t('common.pdfEncrypted'), 'error')
      return
    }
    doc.value = { name: f.name, buffer, count: meta.page_count, size: f.size }
    await resetPages()
  } catch (e) {
    ui.toast(errorMessage(e), 'error')
  }
}
async function resetPages(): Promise<void> {
  const d = doc.value
  if (!d) return
  pages.value = Array.from({ length: d.count }, (_, i) => ({ id: uid(), src: i + 1, rotate: 0, thumb: '' }))
  loadingThumbs.value = true
  try {
    await renderThumbs(d.buffer, d.count, (n, url) => {
      const p = pages.value.find((x) => x.src === n)
      if (p) p.thumb = url
    })
  } catch (e) {
    ui.toast(t('managePdf.thumbsFailed', { msg: errorMessage(e) }), 'error')
  } finally {
    loadingThumbs.value = false
  }
}
function rot(p: PdfPageItem, d: number): void {
  p.rotate = (p.rotate + d + 360) % 360
}
function del(i: number): void {
  pages.value.splice(i, 1)
}
function keepOnly(): void {
  if (!doc.value) return
  const keep = parseRanges(rangeText.value, doc.value.count)
  if (keep === null || !keep.length) {
    ui.toast(t('common.invalidRangeLong'), 'error')
    return
  }
  const kept = pages.value.filter((p) => keep.includes(p.src))
  if (!kept.length) {
    ui.toast(t('managePdf.noMatchingPages'), 'error')
    return
  }
  pages.value = kept
}
const plan = (): PdfTransformStep[] => pages.value.map((p) => ({ page: p.src, rotate: p.rotate }))

async function exportPdf(): Promise<void> {
  if (!doc.value) return
  if (!pages.value.length) {
    ui.toast(t('managePdf.minOnePage'), 'error')
    return
  }
  busy.value = true
  const t0 = performance.now()
  prog.start(t('managePdf.progExport', { count: pages.value.length }), 92)
  try {
    const r = await wasm.transformPdf(doc.value.buffer, plan())
    const blob = new Blob([r.bytes.slice()], { type: 'application/pdf' })
    download(blob, `${baseName(doc.value.name)}-edit.pdf`)
    const total = Math.round(performance.now() - t0)
    prog.finish(t('managePdf.progExportDone'))
    ui.toast(t('managePdf.toastExportDone', { count: pages.value.length, size: fmtBytes(blob.size), ms: total }), 'success')
    void logJob(
      { module_type: 'pdf_manage', file_count: 1, total_input_bytes: doc.value.size, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'pdf', input_bytes: doc.value.size, output_bytes: blob.size, page_count: pages.value.length, exif_stripped: false, duration_ms: r.ms }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(errorMessage(e), 'error')
  } finally {
    busy.value = false
  }
}
async function splitAll(): Promise<void> {
  if (!doc.value) return
  busy.value = true
  const t0 = performance.now()
  prog.start(t('managePdf.progSplitStart', { count: pages.value.length }))
  try {
    const names: string[] = []
    const bufs: ArrayBuffer[] = []
    for (const [i, p] of pages.value.entries()) {
      prog.set(5 + ((i + 1) / pages.value.length) * 80, t('managePdf.progSplitStep', { cur: i + 1, total: pages.value.length }))
      const r = await wasm.transformPdf(doc.value.buffer, [{ page: p.src, rotate: p.rotate }])
      names.push(`${baseName(doc.value.name)}-page-${String(i + 1).padStart(2, '0')}.pdf`)
      bufs.push(r.bytes.slice().buffer)
    }
    prog.phase(86, 97, t('common.zipPreparing'))
    const z = await wasm.zip(names, bufs)
    download(z.bytes, `${baseName(doc.value.name)}-split.zip`, 'application/zip')
    const total = Math.round(performance.now() - t0)
    prog.finish(t('managePdf.progSplitDone', { count: names.length }))
    ui.toast(t('managePdf.toastSplitDone', { count: names.length, size: fmtBytes(z.bytes.byteLength), ms: total }), 'success')
    void logJob(
      { module_type: 'pdf_manage', file_count: names.length, total_input_bytes: doc.value.size, total_output_bytes: z.bytes.byteLength, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'zip', input_bytes: doc.value.size, output_bytes: z.bytes.byteLength, page_count: names.length, exif_stripped: false, duration_ms: total }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(errorMessage(e), 'error')
  } finally {
    busy.value = false
  }
}
onBeforeUnmount(() => {
  files.value = []
  pages.value = []
})
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap gap-2">
      <button class="chip" :class="mode === 'merge' ? 'chip-on' : 'chip-off'" @click="mode = 'merge'">{{ t('managePdf.modeMerge') }}</button>
      <button class="chip" :class="mode === 'pages' ? 'chip-on' : 'chip-off'" @click="mode = 'pages'">{{ t('managePdf.modePages') }}</button>
    </div>

    <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />

    <!-- MERGE -->
    <section v-show="mode === 'merge'" class="space-y-3.5">
      <DropZone
        accept="application/pdf,.pdf"
        :label="t('managePdf.mergeDropLabel')"
        :hint="t('managePdf.mergeDropHint')"
        :show-steps="!files.length"
        :steps="[t('managePdf.mergeStep1'), t('managePdf.mergeStep2'), t('managePdf.mergeStep3')]"
        @files="onMergeFiles"
      />
      <ul class="space-y-2">
        <li
          v-for="(f, i) in files"
          :key="f.id"
          draggable="true"
          class="card flex items-center gap-2 p-3.5! sm:gap-3"
          :class="{ 'drag-over': dragOver === i && mode === 'merge' }"
          @dragstart="dragFrom = i"
          @dragover.prevent="dragOver = i"
          @dragend="dragFrom = dragOver = -1"
          @drop.prevent="reorder(files, i)"
        >
          <span class="hidden cursor-grab text-stone-400 sm:inline">⠿</span>
          <span class="rounded-lg bg-teal-700 px-2 py-0.5 text-xs font-bold text-white">{{ i + 1 }}</span>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-semibold text-stone-800 dark:text-stone-100">{{ f.name }}</p>
            <p v-if="f.error" class="text-xs text-rose-600">{{ f.error }}</p>
            <p v-else class="text-xs text-stone-500">{{ f.pages }} {{ t('common.pagesUnit') }} · {{ fmtBytes(f.size) }}</p>
          </div>
          <div class="flex items-center gap-1">
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" :disabled="i === 0" :aria-label="t('common.moveUp')" @click="moveItem(files, i, -1)">▲</button>
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" :disabled="i === files.length - 1" :aria-label="t('common.moveDown')" @click="moveItem(files, i, 1)">▼</button>
            <button class="btn-danger min-h-0! px-2! py-1! text-xs!" :aria-label="t('common.remove')" @click="files.splice(i, 1)">✕</button>
          </div>
        </li>
      </ul>
      <div v-if="files.length" class="flex gap-2">
        <button class="btn-primary" :disabled="!mergeOk || busy" @click="merge">{{ busy ? t('managePdf.mergingBtn') : t('managePdf.mergeBtn', { count: files.length }) }}</button>
        <button class="btn-danger" @click="files = []">{{ t('common.clear') }}</button>
      </div>
    </section>

    <!-- PAGES -->
    <section v-show="mode === 'pages'" class="space-y-3.5">
      <DropZone
        v-if="!doc"
        accept="application/pdf,.pdf"
        :multiple="false"
        :label="t('managePdf.pagesDropLabel')"
        :hint="t('managePdf.pagesDropHint')"
        :show-steps="true"
        :steps="[t('managePdf.pagesStep1'), t('managePdf.pagesStep2'), t('managePdf.pagesStep3')]"
        @files="onPagesFile"
      />
      <template v-else>
        <div class="card flex flex-wrap items-center gap-2 p-3.5!">
          <div class="mr-auto min-w-0">
            <p class="truncate text-sm font-semibold">{{ doc.name }}</p>
            <p class="text-xs text-stone-500">{{ t('managePdf.pagesMeta', { orig: doc.count, left: pages.length }) }} <span v-if="loadingThumbs">{{ t('managePdf.loadingThumbs') }}</span></p>
          </div>
          <input v-model="rangeText" class="input w-44!" :placeholder="t('managePdf.rangePlaceholder')" @keydown.enter="keepOnly" />
          <button class="btn-ghost text-xs!" @click="keepOnly">{{ t('managePdf.keepRangeBtn') }}</button>
          <button class="btn-ghost text-xs!" @click="resetPages">{{ t('common.reset') }}</button>
          <button class="btn-danger text-xs!" @click="((doc = null), (pages = []))">{{ t('common.changeFile') }}</button>
        </div>
        <div class="flex flex-wrap gap-2">
          <button class="btn-primary" :disabled="busy || !pages.length" @click="exportPdf">{{ t('managePdf.saveNewPdfBtn') }}</button>
          <button class="btn-ghost" :disabled="busy || !pages.length" @click="splitAll">{{ t('managePdf.splitPerPageBtn') }}</button>
          <button class="btn-ghost" :disabled="busy || !pages.length" @click="rotateAll(90)">{{ t('common.rotateAll90') }}</button>
        </div>
        <ul class="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          <li
            v-for="(p, i) in pages"
            :key="p.id"
            draggable="true"
            class="card cursor-grab p-2!"
            :class="{ 'drag-over': dragOver === i && mode === 'pages', 'opacity-50': dragFrom === i }"
            @dragstart="dragFrom = i"
            @dragover.prevent="dragOver = i"
            @dragend="dragFrom = dragOver = -1"
            @drop.prevent="reorder(pages, i)"
          >
            <div class="relative flex aspect-3/4 cursor-zoom-in items-center justify-center overflow-hidden rounded-xl bg-stone-100 dark:bg-stone-800" @click="openZoom(p)">
              <img v-if="p.thumb" :src="p.thumb" class="max-h-full max-w-full transition-transform" :style="{ transform: `rotate(${p.rotate}deg)` }" alt="" />
              <span v-else class="text-xs text-stone-400">…</span>
              <span class="absolute left-1.5 top-1.5 rounded-lg bg-stone-900/75 px-1.5 py-0.5 text-[11px] font-medium text-white">{{ t('common.pageShort') }} {{ p.src }}</span>
            </div>
            <div class="mt-1.5 flex justify-between gap-0.5">
              <button class="btn-ghost min-h-0! px-1.5! py-1! text-xs!" :disabled="i === 0" :aria-label="t('common.moveLeft')" @click="moveItem(pages, i, -1)">◀</button>
              <button class="btn-ghost min-h-0! px-1.5! py-1! text-xs!" :aria-label="t('common.rotateLeft')" @click="rot(p, -90)">⟲</button>
              <button class="btn-ghost min-h-0! px-1.5! py-1! text-xs!" :aria-label="t('common.rotateRight')" @click="rot(p, 90)">⟳</button>
              <button class="btn-ghost min-h-0! px-1.5! py-1! text-xs!" :disabled="i === pages.length - 1" :aria-label="t('common.moveRight')" @click="moveItem(pages, i, 1)">▶</button>
              <button class="btn-danger min-h-0! px-1.5! py-1! text-xs!" :aria-label="t('managePdf.deletePageAria')" @click="del(i)">✕</button>
            </div>
          </li>
        </ul>
      </template>
    </section>

    <div v-if="zoomPage" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="zoomPage = null">
      <div class="max-h-[90vh] w-full max-w-3xl overflow-auto rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
        <div class="mb-2 flex items-center justify-between">
          <p class="text-sm font-semibold">{{ t('managePdf.previewPageTitle', { page: zoomPage.src }) }}</p>
          <button class="btn-ghost" @click="zoomPage = null">{{ t('common.close') }}</button>
        </div>
        <div class="flex justify-center overflow-hidden py-2">
          <img :src="zoomPage.url" class="max-h-[75vh] rounded-xl transition-transform" :style="{ transform: `rotate(${zoomPage.rotate}deg)` }" alt="" />
        </div>
      </div>
    </div>
  </div>
</template>
