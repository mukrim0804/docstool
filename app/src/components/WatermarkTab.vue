<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import DropZone from './DropZone.vue'
import ResultList from './ResultList.vue'
import ProgressBar from './ProgressBar.vue'
import { useBatch } from '../lib/useBatch'
import { useProgress } from '../lib/useProgress'
import { wasm } from '../lib/wasmClient'
import { db, logJob, uid } from '../lib/db'
import { useStaged, useUi } from '../stores/app'
import {
  baseName,
  download,
  errorMessage,
  extFor,
  fmtBytes,
  getDeviceLimits,
  isImage,
  mimeFor,
  saved,
  todayId,
  toJpegIfNeeded,
} from '../lib/files'
import { messages, useI18n } from '../i18n'
import type {
  BatchItem,
  ProcessResult,
  WasmCompressOptions,
  WasmWatermarkOptions,
  WatermarkConfig,
  WatermarkPattern,
  WatermarkPreset,
} from '../types/localdoc'

const { locale, t } = useI18n()
const ui = useUi()
const staged = useStaged()
const { items, running, progress, add, remove, clear, runAll } = useBatch<ProcessResult>()
const prog = useProgress()
const limits = getDeviceLimits()

const systemPresets = computed<WatermarkPreset[]>(() => [
  { id: 'sys-doc', name: t('watermark.presetDocName'), text: t('watermark.presetDocText'), append_date: true, pattern: 'diagonal_repeat', angle: -30, opacity: 38, font_size: 26, color: '#dc2626', spacing: 52 },
  { id: 'sys-bank', name: t('watermark.presetBankName'), text: t('watermark.presetBankText'), append_date: true, pattern: 'bottom', angle: 0, opacity: 45, font_size: 24, color: '#dc2626', spacing: 50 },
  { id: 'sys-copy', name: t('watermark.presetCopyName'), text: t('watermark.presetCopyText'), append_date: false, pattern: 'center', angle: -20, opacity: 30, font_size: 42, color: '#ffffff', spacing: 60 },
])
const custom = ref<WatermarkPreset[]>([])
const f = ref<WatermarkConfig>({ ...systemPresets.value[0] })
const showAdvanced = ref<boolean>(false)
const combo = ref<boolean>(true)
const comboKb = ref<number>(200)
const presetName = ref<string>('')

// If user hasn't customized the default watermark text, update it cleanly when switching ID/EN.
const presetTextKeys = ['presetDocText', 'presetBankText', 'presetCopyText'] as const
watch(locale, (nextLoc, prevLoc) => {
  const prevDict = messages[prevLoc]?.watermark
  const nextDict = messages[nextLoc]?.watermark
  if (!prevDict || !nextDict) return
  for (const key of presetTextKeys) {
    if (f.value.text === prevDict[key]) {
      f.value.text = nextDict[key]
      break
    }
  }
})

const colors = computed<Array<[string, string]>>(() => [
  [t('watermark.colorRed'), '#dc2626'],
  [t('watermark.colorWhite'), '#ffffff'],
  [t('watermark.colorDarkSlate'), '#334155'],
  [t('watermark.colorTeal'), '#0f766e'],
])

const positions = computed<Array<[WatermarkPattern, string]>>(() => [
  ['diagonal_repeat', t('watermark.posDiagonal')],
  ['top', t('watermark.posTop')],
  ['bottom', t('watermark.posBottom')],
  ['center', t('watermark.posCenter')],
  ['corner', t('watermark.posCorner')],
])

const finalText = computed<string>(() => (f.value.append_date ? `${f.value.text} • ${todayId()}` : f.value.text))
const wmOpts = computed<WasmWatermarkOptions>(() => ({
  text: finalText.value,
  pattern: f.value.pattern,
  angle_deg: f.value.angle,
  opacity: f.value.opacity / 100,
  font_size: f.value.font_size,
  color_hex: f.value.color,
  spacing: f.value.spacing,
}))
const compOpts = (maxDim = 0): WasmCompressOptions => ({
  format: 'jpeg',
  quality: 90,
  max_dim: maxDim,
  target_kb: combo.value ? comboKb.value : 0,
})

onMounted(async () => {
  custom.value = (await db.all('watermark_presets')).sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
})

function applyPreset(p: WatermarkPreset): void {
  f.value = { ...p }
}
async function savePreset(): Promise<void> {
  const name = presetName.value.trim()
  if (!name) {
    ui.toast(t('common.presetNameRequired'), 'error')
    return
  }
  const p: WatermarkPreset = { ...f.value, id: uid(), name, created_at: Date.now() }
  await db.put('watermark_presets', p)
  custom.value.push(p)
  presetName.value = ''
  ui.toast(t('common.presetSaved'), 'success')
}
async function removePreset(p: WatermarkPreset): Promise<void> {
  await db.del('watermark_presets', p.id)
  custom.value = custom.value.filter((x) => x.id !== p.id)
}

function onFiles(files: File[]): void {
  const ok = files.filter(isImage)
  if (ok.length < files.length) ui.toast(t('common.skippedNotImage', { count: files.length - ok.length }), 'error')
  const room = limits.maxFiles - items.value.length
  let list = ok.slice(0, Math.max(0, room))
  if (ok.length > room) {
    ui.toast(
      t('common.maxFilesBatch', {
        max: limits.maxFiles,
        mobile: limits.isMobile ? t('common.mobileMemoryMode') : '',
      }),
      'error',
    )
  }
  const maxBytes = limits.maxMb * 1024 * 1024
  const big = list.filter((x) => x.size > maxBytes)
  if (big.length) ui.toast(t('common.skippedTooLarge', { count: big.length, mb: limits.maxMb }), 'error')
  list = list.filter((x) => x.size <= maxBytes)
  add(list)
}

// ---- live preview (debounced) on the first image ----
const previewUrl = ref<string>('')
const previewMs = ref<number>(0)
const previewing = ref<boolean>(false)
const zoomPreview = ref<boolean>(false)
let timer: ReturnType<typeof setTimeout> | undefined
let token = 0
const first = computed<BatchItem<ProcessResult> | undefined>(() => items.value[0])

function resetPreview(): void {
  if (timer !== undefined) clearTimeout(timer)
  token++
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = ''
  previewMs.value = 0
  previewing.value = false
}

function schedulePreview(): void {
  if (!first.value) {
    resetPreview()
    return
  }
  if (timer !== undefined) clearTimeout(timer)
  timer = setTimeout(() => {
    void runPreview()
  }, 90)
}
async function runPreview(): Promise<void> {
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
    const url = URL.createObjectURL(new Blob([r.bytes.slice()], { type: 'image/jpeg' }))
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = url
    previewMs.value = r.ms
  } catch (e) {
    if (my === token) ui.toast(errorMessage(e), 'error')
  } finally {
    if (my === token) previewing.value = false
  }
}
watch([wmOpts, () => first.value?.id], schedulePreview, { deep: true })
onBeforeUnmount(resetPreview)

async function processOne(it: BatchItem<ProcessResult>): Promise<ProcessResult> {
  const buffer = await toJpegIfNeeded(it.file)
  const r = await wasm.watermark(buffer, wmOpts.value, compOpts())
  const blob = new Blob([r.bytes.slice()], { type: mimeFor(r.meta.format) })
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

type DoneBatchItem = BatchItem<ProcessResult> & { result: ProcessResult }
const isDoneItem = (i: BatchItem<ProcessResult>): i is DoneBatchItem => i.status === 'done' && i.result !== null

async function start(): Promise<void> {
  const t0 = performance.now()
  const tot = items.value.length
  prog.start(t('watermark.progStart', { count: tot }), tot === 1 ? 88 : 15)
  await runAll(processOne, limits.concurrency, (doneCount, all) => {
    prog.set(Math.max(5, Math.round((doneCount / Math.max(1, all)) * 98)), t('watermark.progStep', { done: doneCount, total: all }))
  })
  const done = items.value.filter(isDoneItem)
  if (!done.length) {
    prog.reset()
    return
  }
  const inB = done.reduce((s, i) => s + i.origSize, 0)
  const outB = done.reduce((s, i) => s + i.result.size, 0)
  const total = Math.round(performance.now() - t0)
  prog.finish(t('watermark.progDone', { count: done.length }))
  ui.toast(t('watermark.toastDone', { ms: total, inB: fmtBytes(inB), outB: fmtBytes(outB) }), 'success')
  void logJob(
    { module_type: 'watermark', file_count: done.length, total_input_bytes: inB, total_output_bytes: outB, saved_percent: saved(inB, outB), duration_ms: total },
    done.map((i) => ({ file_extension: extFor(i.result.format), input_bytes: i.origSize, output_bytes: i.result.size, final_quality: i.result.quality, exif_stripped: true, duration_ms: i.result.ms })),
  )
}
const outName = (it: DoneBatchItem): string => `${baseName(it.name)}-watermark.${extFor(it.result.format)}`
const downloadOne = (it: BatchItem<ProcessResult>): void => {
  if (!it.result) return
  download(it.result.blob, outName(it as DoneBatchItem))
}
async function downloadZip(): Promise<void> {
  const done = items.value.filter(isDoneItem)
  prog.start(t('common.zipPreparingCount', { count: done.length }), 88)
  try {
    const r = await wasm.zip(done.map(outName), await Promise.all(done.map((i) => i.result.blob.arrayBuffer())))
    download(r.bytes, t('watermark.zipFilename'), 'application/zip')
    prog.finish(t('common.zipReady'))
  } catch (e) {
    prog.reset()
    ui.toast(t('common.zipFailed', { msg: errorMessage(e) }), 'error')
  }
}
function toPdf(list: BatchItem<ProcessResult>[]): void {
  const ready = list.filter(isDoneItem)
  if (!ready.length) return
  staged.add(ready.map((i) => ({ name: outName(i), blob: i.result.blob })))
  ui.toast(t('common.sentToPdf', { count: ready.length }), 'success')
  ui.tab = 'pdf'
}
const doneItems = computed<DoneBatchItem[]>(() => items.value.filter(isDoneItem))
</script>

<template>
  <div class="grid gap-5 lg:grid-cols-[350px_1fr]">
    <section class="card space-y-4">
      <div>
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('watermark.title') }}</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('watermark.subtitle') }}</p>
      </div>

      <div>
        <label class="label">{{ t('watermark.quickTemplates') }}</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in systemPresets" :key="p.id" class="chip chip-off" @click="applyPreset(p)">{{ p.name }}</button>
          <span v-for="p in custom" :key="p.id" class="chip chip-off inline-flex items-center gap-1">
            <button class="cursor-pointer" @click="applyPreset(p)">{{ p.name }}</button>
            <button class="cursor-pointer text-rose-500" :aria-label="t('common.deletePreset')" @click="removePreset(p)">×</button>
          </span>
        </div>
      </div>

      <div>
        <label class="label">{{ t('watermark.textLabel') }}</label>
        <input v-model="f.text" class="input" maxlength="80" />
        <label class="mt-2 flex items-center gap-2 text-xs text-stone-600 dark:text-stone-300">
          <input v-model="f.append_date" type="checkbox" class="accent-teal-700" />
          {{ t('watermark.appendDate', { date: todayId() }) }}
        </label>
      </div>

      <div>
        <label class="label">{{ t('watermark.positionLabel') }}</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="[v, l] in positions" :key="v" class="chip" :class="f.pattern === v ? 'chip-on' : 'chip-off'" @click="f.pattern = v">{{ l }}</button>
        </div>
        <p class="mt-1.5 text-[11px] text-stone-500 dark:text-stone-400">{{ t('watermark.positionTip') }}</p>
      </div>

      <label class="flex items-center gap-2 text-xs font-medium text-stone-700 dark:text-stone-300">
        <input v-model="combo" type="checkbox" class="accent-teal-700" />
        {{ t('watermark.comboPrefix') }}
        <select v-model.number="comboKb" class="input w-24! py-1! text-xs!" :disabled="!combo"><option :value="100">100 KB</option><option :value="200">200 KB</option><option :value="500">500 KB</option></select>
        {{ t('watermark.comboSuffix') }}
      </label>

      <button type="button" class="adv-toggle" @click="showAdvanced = !showAdvanced">
        <span>{{ t('watermark.advancedToggle') }}</span>
        <span>{{ showAdvanced ? '▴' : '▾' }}</span>
      </button>

      <div v-if="showAdvanced" class="space-y-3 rounded-xl border border-stone-200/80 bg-stone-50/50 p-3.5 dark:border-stone-800 dark:bg-stone-900/40">
        <div class="grid grid-cols-2 gap-3">
          <div><label class="label">{{ t('watermark.angle', { val: f.angle }) }}</label><input v-model.number="f.angle" type="range" min="-45" max="45" class="w-full accent-teal-700" /></div>
          <div><label class="label">{{ t('watermark.opacity', { val: f.opacity }) }}</label><input v-model.number="f.opacity" type="range" min="10" max="70" class="w-full accent-teal-700" /></div>
          <div><label class="label">{{ t('watermark.fontSize', { val: f.font_size }) }}</label><input v-model.number="f.font_size" type="range" min="14" max="64" class="w-full accent-teal-700" /></div>
          <div><label class="label">{{ t('watermark.spacing', { val: f.spacing }) }}</label><input v-model.number="f.spacing" type="range" min="10" max="160" class="w-full accent-teal-700" /></div>
        </div>

        <div>
          <label class="label">{{ t('watermark.textColor') }}</label>
          <div class="flex items-center gap-2">
            <button v-for="[n, c] in colors" :key="c" class="h-7 w-7 cursor-pointer rounded-full border-2" :class="f.color === c ? 'border-teal-600 ring-2 ring-teal-600/30' : 'border-stone-300'" :style="{ background: c }" :title="n" @click="f.color = c" />
            <input v-model="f.color" type="color" class="h-7 w-9 cursor-pointer rounded" />
          </div>
        </div>

        <div class="flex gap-2 border-t border-stone-200 pt-3 dark:border-stone-800">
          <input v-model="presetName" class="input" :placeholder="t('watermark.saveTemplatePlaceholder')" maxlength="40" />
          <button class="btn-ghost shrink-0" @click="savePreset">{{ t('common.save') }}</button>
        </div>
      </div>
    </section>

    <section class="space-y-3.5">
      <DropZone
        :label="t('watermark.dropLabel', { maxFiles: limits.maxFiles, maxMb: limits.maxMb })"
        :hint="t('watermark.dropHint')"
        :show-steps="!items.length"
        :steps="[t('watermark.step1'), t('watermark.step2'), t('watermark.step3')]"
        @files="onFiles"
      />

      <div v-if="first" class="card">
        <div class="mb-2 flex items-center justify-between text-xs text-stone-500">
          <span>{{ t('watermark.livePreview') }}</span>
          <span v-if="previewing">{{ t('watermark.updating') }}</span><span v-else-if="previewMs">{{ previewMs }} ms</span>
        </div>
        <img v-if="previewUrl" :src="previewUrl" class="mx-auto max-h-100 cursor-zoom-in rounded-xl" :alt="t('watermark.previewAlt')" @click="zoomPreview = true" />
        <div v-else class="py-10 text-center text-sm text-stone-400">{{ t('watermark.preparingPreview') }}</div>
      </div>

      <div v-if="zoomPreview && previewUrl" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="zoomPreview = false">
        <div class="max-h-[90vh] w-full max-w-4xl overflow-auto rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
          <div class="mb-2 flex items-center justify-between">
            <p class="text-sm font-semibold">{{ t('watermark.zoomTitle', { name: first?.name }) }}</p>
            <button class="btn-ghost" @click="zoomPreview = false">{{ t('common.close') }}</button>
          </div>
          <img :src="previewUrl" class="mx-auto max-h-[76vh] rounded-xl" alt="" />
        </div>
      </div>

      <div v-if="items.length" class="flex flex-wrap items-center gap-2">
        <button class="btn-primary" :disabled="running" @click="start">{{ running ? t('compress.processingBtn', { done: progress.done, total: progress.total }) : t('watermark.applyBtn', { count: items.length }) }}</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="downloadZip">{{ t('common.downloadAllZip') }}</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="toPdf(doneItems)">{{ t('common.sendToPdf') }}</button>
        <button class="btn-danger" :disabled="running" @click="clear">{{ t('common.clear') }}</button>
      </div>
      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />
      <ResultList :items="items" @remove="remove" @download="downloadOne" @to-pdf="(it) => toPdf([it])" />
    </section>
  </div>
</template>
