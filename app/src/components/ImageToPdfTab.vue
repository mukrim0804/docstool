<script setup lang="ts">
import { ref, computed, watch, onActivated, onBeforeUnmount, onMounted } from 'vue'
import DropZone from './DropZone.vue'
import ProgressBar from './ProgressBar.vue'
import { wasm } from '../lib/wasmClient'
import { getSettings, logJob, saveSettings, uid } from '../lib/db'
import { useProgress } from '../lib/useProgress'
import { useStaged, useUi } from '../stores/app'
import { download, errorMessage, fmtBytes, isImage, rotateImageBlob, toJpegIfNeeded } from '../lib/files'
import { messages, useI18n } from '../i18n'
import type { ImagePageItem, PdfImageQuality, PdfPageSize, StagedEntry } from '../types/localdoc'

const { locale, t } = useI18n()
const ui = useUi()
const staged = useStaged()
const pages = ref<ImagePageItem[]>([])
const busy = ref<boolean>(false)
const prog = useProgress()
const pageSize = ref<PdfPageSize>('a4_portrait')
const margin = ref<number>(10)
const quality = ref<PdfImageQuality>('standard')
const fileName = ref<string>(t('imageToPdf.defaultFileName'))
const dragIndex = ref<number>(-1)
const overIndex = ref<number>(-1)

watch(locale, (nextLoc, prevLoc) => {
  const prevDef = messages[prevLoc]?.imageToPdf?.defaultFileName
  const nextDef = messages[nextLoc]?.imageToPdf?.defaultFileName
  if (prevDef && nextDef && fileName.value === prevDef) {
    fileName.value = nextDef
  }
})

const qualityOptions = computed<Array<[PdfImageQuality, string]>>(() => [
  ['light', t('imageToPdf.qualLight')],
  ['standard', t('imageToPdf.qualStandard')],
  ['sharp', t('imageToPdf.qualSharp')],
])

function addBlobs(list: StagedEntry[]): void {
  for (const e of list) pages.value.push({ id: uid(), name: e.name, blob: e.blob, url: URL.createObjectURL(e.blob) })
}
function pullStaged(): void {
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

function onFiles(files: File[]): void {
  const ok = files.filter(isImage)
  if (ok.length < files.length) ui.toast(t('imageToPdf.skippedFiles', { count: files.length - ok.length }), 'error')
  addBlobs(ok.map((f) => ({ name: f.name, blob: f })))
}
function remove(i: number): void {
  URL.revokeObjectURL(pages.value[i].url)
  pages.value.splice(i, 1)
}
function move(i: number, d: number): void {
  const j = i + d
  if (j < 0 || j >= pages.value.length) return
  const [x] = pages.value.splice(i, 1)
  pages.value.splice(j, 0, x)
}
async function rotate(i: number): Promise<void> {
  const p = pages.value[i]
  try {
    const blob = await rotateImageBlob(p.blob, 90)
    URL.revokeObjectURL(p.url)
    p.blob = blob
    p.url = URL.createObjectURL(blob)
  } catch (e) {
    ui.toast(t('imageToPdf.rotateFailed', { msg: errorMessage(e) }), 'error')
  }
}
function drop(to: number): void {
  const from = dragIndex.value
  dragIndex.value = overIndex.value = -1
  if (from < 0 || from === to) return
  const [x] = pages.value.splice(from, 1)
  pages.value.splice(to, 0, x)
}
function clear(): void {
  pages.value.forEach((p) => URL.revokeObjectURL(p.url))
  pages.value = []
}

const info = ref<{ pages: number; size: number; ms: number } | null>(null)
async function build(): Promise<void> {
  void saveSettings({ default_pdf_page_size: pageSize.value, default_pdf_margin_mm: margin.value })
  busy.value = true
  const t0 = performance.now()
  prog.start(t('imageToPdf.progStart', { count: pages.value.length }))
  try {
    const buffers: ArrayBuffer[] = []
    for (let i = 0; i < pages.value.length; i++) {
      prog.set(5 + ((i + 1) / pages.value.length) * 55, t('imageToPdf.progRead', { cur: i + 1, total: pages.value.length }))
      buffers.push(await toJpegIfNeeded(pages.value[i].blob))
    }
    prog.phase(62, 95, t('imageToPdf.progBuild'))
    const inB = pages.value.reduce((s, p) => s + p.blob.size, 0)
    const r = await wasm.imagesToPdf(buffers, { page_size: pageSize.value, margin_mm: margin.value, quality: quality.value })
    const blob = new Blob([r.bytes.slice()], { type: 'application/pdf' })
    const name = (fileName.value.trim() || t('imageToPdf.defaultFileName')) + '.pdf'
    download(blob, name)
    const total = Math.round(performance.now() - t0)
    info.value = { pages: pages.value.length, size: blob.size, ms: r.ms }
    prog.finish(t('imageToPdf.progDone', { count: pages.value.length }))
    ui.toast(t('imageToPdf.toastDone', { count: pages.value.length, size: fmtBytes(blob.size), ms: total }), 'success')
    void logJob(
      { module_type: 'img_to_pdf', file_count: pages.value.length, total_input_bytes: inB, total_output_bytes: blob.size, saved_percent: 0, duration_ms: total },
      [{ file_extension: 'pdf', input_bytes: inB, output_bytes: blob.size, page_count: pages.value.length, exif_stripped: true, duration_ms: r.ms }],
    )
  } catch (e) {
    prog.reset()
    ui.toast(errorMessage(e), 'error')
  } finally {
    busy.value = false
  }
}
const canBuild = computed<boolean>(() => pages.value.length > 0 && !busy.value)
const totalSize = computed<number>(() => pages.value.reduce((s, p) => s + (p.blob?.size || 0), 0))
async function rotateAll(): Promise<void> {
  for (let i = 0; i < pages.value.length; i++) await rotate(i)
}
</script>

<template>
  <div class="grid gap-5 lg:grid-cols-[330px_1fr]">
    <section class="card space-y-4">
      <div>
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('imageToPdf.title') }}</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('imageToPdf.subtitle') }}</p>
      </div>
      <div>
        <label class="label">{{ t('imageToPdf.pageSize') }}</label>
        <select v-model="pageSize" class="input">
          <option value="a4_portrait">{{ t('imageToPdf.sizeA4Portrait') }}</option>
          <option value="a4_landscape">{{ t('imageToPdf.sizeA4Landscape') }}</option>
          <option value="f4">{{ t('imageToPdf.sizeF4') }}</option>
          <option value="fit">{{ t('imageToPdf.sizeFit') }}</option>
        </select>
      </div>
      <div>
        <label class="label">{{ t('imageToPdf.marginLabel') }}</label>
        <select v-model.number="margin" class="input">
          <option :value="0">{{ t('imageToPdf.marginNone') }}</option>
          <option :value="10">{{ t('imageToPdf.marginClean') }}</option>
          <option :value="15">{{ t('imageToPdf.marginWide') }}</option>
        </select>
      </div>
      <div>
        <label class="label">{{ t('imageToPdf.qualityLabel') }}</label>
        <div class="flex gap-1.5">
          <button v-for="[v, l] in qualityOptions" :key="v" class="chip" :class="quality === v ? 'chip-on' : 'chip-off'" @click="quality = v">{{ l }}</button>
        </div>
      </div>
      <div>
        <label class="label">{{ t('imageToPdf.outputNameLabel') }}</label>
        <input v-model="fileName" class="input" />
      </div>
      <button class="btn-primary w-full" :disabled="!canBuild" @click="build">{{ busy ? t('imageToPdf.buildingBtn') : t('imageToPdf.buildBtn', { count: pages.length }) }}</button>
      <p v-if="info" class="soft-note">{{ t('imageToPdf.lastCreated', { pages: info.pages, size: fmtBytes(info.size), ms: info.ms }) }}</p>
    </section>

    <section class="space-y-3.5">
      <DropZone
        :label="t('imageToPdf.dropLabel')"
        :hint="t('imageToPdf.dropHint')"
        :show-steps="!pages.length"
        :steps="[t('imageToPdf.step1'), t('imageToPdf.step2'), t('imageToPdf.step3')]"
        @files="onFiles"
      />
      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />
      <div v-if="pages.length" class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-xs text-stone-500">{{ t('imageToPdf.summaryLine', { count: pages.length, size: fmtBytes(totalSize) }) }}</p>
        <div class="flex gap-2">
          <button class="btn-ghost py-1! text-xs!" @click="rotateAll">{{ t('common.rotateAll90') }}</button>
          <button class="btn-danger py-1! text-xs!" @click="clear">{{ t('common.clear') }}</button>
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
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" :aria-label="t('common.moveLeft')" @click="move(i, -1)">◀</button>
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" :aria-label="t('common.rotate90')" @click="rotate(i)">⟳</button>
            <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" :aria-label="t('common.moveRight')" @click="move(i, 1)">▶</button>
            <button class="btn-danger min-h-0! px-2! py-1! text-xs!" :aria-label="t('common.remove')" @click="remove(i)">✕</button>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
