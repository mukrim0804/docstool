<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import DropZone from './DropZone.vue'
import ResultList from './ResultList.vue'
import ProgressBar from './ProgressBar.vue'
import { useBatch } from '../lib/useBatch'
import { useProgress } from '../lib/useProgress'
import { wasm } from '../lib/wasmClient'
import { db, getSettings, logJob, saveSettings, uid } from '../lib/db'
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
  toJpegIfNeeded,
} from '../lib/files'
import { useI18n } from '../i18n'
import type {
  BatchItem,
  CompressionPreset,
  CompressMode,
  ImageFormat,
  ProcessResult,
  WasmCompressOptions,
} from '../types/localdoc'

const { t } = useI18n()
const ui = useUi()
const staged = useStaged()
const { items, running, progress, add, remove, clear, runAll } = useBatch<ProcessResult>()
const prog = useProgress()
const limits = getDeviceLimits()

const systemPresets = computed<CompressionPreset[]>(() => [
  { id: 'sys-cpns', name: t('compress.presetCpns'), mode: 'target', target_kb: 200, quality: 80, format: 'jpeg', max_dim: 1920, is_system_default: true },
  { id: 'sys-produk', name: t('compress.presetProduct'), mode: 'target', target_kb: 300, quality: 82, format: 'jpeg', max_dim: 1600, is_system_default: true },
  { id: 'sys-ringan', name: t('compress.presetFast'), mode: 'target', target_kb: 100, quality: 75, format: 'jpeg', max_dim: 1280, is_system_default: true },
  { id: 'sys-tajam', name: t('compress.presetSharp'), mode: 'manual', target_kb: 0, quality: 88, format: 'jpeg', max_dim: 0, is_system_default: true },
])

const customPresets = ref<CompressionPreset[]>([])
const presetName = ref<string>('')
const showAdvanced = ref<boolean>(false)
const mode = ref<CompressMode>('target')
const targetKb = ref<number>(200)
const customKb = ref<string>('')
const quality = ref<number>(80)
const format = ref<ImageFormat>('jpeg')
const maxDim = ref<number>(0)

const presets = [100, 200, 500, 1024]
const effectiveKb = computed<number>(() => (customKb.value ? Math.max(10, parseInt(customKb.value) || 0) : targetKb.value))

onMounted(async () => {
  try {
    const s = await getSettings()
    if (s.default_target_kb) targetKb.value = s.default_target_kb
    if (s.default_image_format === 'png' || s.default_image_format === 'jpeg') format.value = s.default_image_format
    customPresets.value = (await db.all('compression_presets')).sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
  } catch {}
})

function applyPreset(p: CompressionPreset): void {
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

async function savePreset(): Promise<void> {
  const name = presetName.value.trim()
  if (!name) {
    ui.toast(t('common.presetNameRequired'), 'error')
    return
  }
  const resolvedFormat: ImageFormat = mode.value === 'target' ? 'jpeg' : format.value
  const p: CompressionPreset = {
    id: uid(),
    name,
    mode: mode.value,
    output_format: resolvedFormat,
    format: resolvedFormat,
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
  ui.toast(t('common.presetSaved'), 'success')
}

async function removePreset(p: CompressionPreset): Promise<void> {
  await db.del('compression_presets', p.id)
  customPresets.value = customPresets.value.filter((x) => x.id !== p.id)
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
  const big = list.filter((f) => f.size > maxBytes)
  if (big.length) ui.toast(t('common.skippedTooLarge', { count: big.length, mb: limits.maxMb }), 'error')
  list = list.filter((f) => f.size <= maxBytes)
  add(list)
}

async function processOne(it: BatchItem<ProcessResult>): Promise<ProcessResult> {
  const wantPng = mode.value === 'manual' && format.value === 'png'
  const buffer = await toJpegIfNeeded(it.file, wantPng)
  const opts: WasmCompressOptions = {
    format: mode.value === 'target' ? 'jpeg' : format.value,
    quality: quality.value,
    max_dim: maxDim.value,
    target_kb: mode.value === 'target' ? effectiveKb.value : 0,
  }
  const r = await wasm.compress(buffer, opts)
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
    engine: r.meta.engine || 'rust_wasm',
    ms: r.ms,
  }
}

type DoneBatchItem = BatchItem<ProcessResult> & { result: ProcessResult }
const isDoneItem = (i: BatchItem<ProcessResult>): i is DoneBatchItem => i.status === 'done' && i.result !== null

async function start(): Promise<void> {
  void saveSettings({ default_target_kb: effectiveKb.value, default_image_format: format.value })
  const t0 = performance.now()
  const totalCount = items.value.length
  prog.start(t('compress.progStart', { count: totalCount }), totalCount === 1 ? 88 : 15)
  await runAll(processOne, limits.concurrency, (doneCount, tot) => {
    prog.set(Math.max(5, Math.round((doneCount / Math.max(1, tot)) * 98)), t('compress.progStep', { done: doneCount, total: tot }))
  })
  const done = items.value.filter(isDoneItem)
  if (!done.length) {
    prog.reset()
    return
  }
  const inB = done.reduce((s, i) => s + i.origSize, 0)
  const outB = done.reduce((s, i) => s + i.result.size, 0)
  const total = Math.round(performance.now() - t0)
  const usedFallback = done.some((i) => i.result.engine === 'canvas_fallback')
  const engineLabel = usedFallback ? t('common.fallbackEngine') : t('common.wasmEngine')
  const pct = saved(inB, outB)
  prog.finish(t('compress.progDone', { count: done.length, pct }))
  ui.toast(
    t('compress.toastDone', { engine: engineLabel, ms: total, pct, inB: fmtBytes(inB), outB: fmtBytes(outB) }),
    'success',
  )
  void logJob(
    {
      module_type: 'compress',
      file_count: done.length,
      total_input_bytes: inB,
      total_output_bytes: outB,
      saved_percent: pct,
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

const outName = (it: DoneBatchItem): string => `${baseName(it.name)}-compressed.${extFor(it.result.format)}`
function downloadOne(it: BatchItem<ProcessResult>): void {
  if (!it.result) return
  download(it.result.blob, outName(it as DoneBatchItem))
}
async function downloadZip(): Promise<void> {
  const done = items.value.filter(isDoneItem)
  prog.start(t('common.zipPreparingCount', { count: done.length }), 88)
  try {
    const buffers = await Promise.all(done.map((i) => i.result.blob.arrayBuffer()))
    const r = await wasm.zip(done.map(outName), buffers)
    download(r.bytes, t('compress.zipFilename'), 'application/zip')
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
        <h2 class="text-base font-bold text-stone-900 dark:text-stone-100">{{ t('compress.title') }}</h2>
        <p class="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{{ t('compress.subtitle') }}</p>
      </div>

      <div>
        <label class="label">{{ t('compress.quickPick') }}</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in systemPresets" :key="p.id" class="chip chip-off" @click="applyPreset(p)">{{ p.name }}</button>
          <span v-for="p in customPresets" :key="p.id" class="chip chip-off inline-flex items-center gap-1">
            <button class="cursor-pointer" @click="applyPreset(p)">{{ p.name }}</button>
            <button class="cursor-pointer text-rose-500" :aria-label="t('common.deletePreset')" @click="removePreset(p)">×</button>
          </span>
        </div>
      </div>

      <div v-if="mode === 'target'" class="space-y-2">
        <label class="label">{{ t('compress.targetUnder') }}</label>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="p in presets" :key="p" class="chip" :class="!customKb && targetKb === p ? 'chip-on' : 'chip-off'" @click="((targetKb = p), (customKb = ''))">
            &lt; {{ p >= 1024 ? p / 1024 + ' MB' : p + ' KB' }}
          </button>
        </div>
        <input v-model="customKb" class="input" type="number" min="10" :placeholder="t('compress.customKbPlaceholder')" />
      </div>

      <button type="button" class="adv-toggle" @click="showAdvanced = !showAdvanced">
        <span>{{ t('compress.advancedToggle') }}</span>
        <span>{{ showAdvanced ? '▴' : '▾' }}</span>
      </button>

      <div v-if="showAdvanced" class="space-y-3.5 rounded-xl border border-stone-200/80 bg-stone-50/50 p-3.5 dark:border-stone-800 dark:bg-stone-900/40">
        <div>
          <label class="label">{{ t('compress.modeLabel') }}</label>
          <div class="flex gap-2">
            <button class="chip" :class="mode === 'target' ? 'chip-on' : 'chip-off'" @click="mode = 'target'">{{ t('compress.modeTarget') }}</button>
            <button class="chip" :class="mode === 'manual' ? 'chip-on' : 'chip-off'" @click="mode = 'manual'">{{ t('compress.modeManual') }}</button>
          </div>
        </div>

        <div v-if="mode === 'manual'" class="space-y-3">
          <div>
            <label class="label">{{ t('compress.outputFormat') }}</label>
            <select v-model="format" class="input">
              <option value="jpeg">{{ t('compress.formatJpg') }}</option>
              <option value="png">{{ t('compress.formatPng') }}</option>
            </select>
          </div>
          <div v-if="format === 'jpeg'">
            <label class="label">{{ t('compress.imageQuality', { quality }) }}</label>
            <input v-model.number="quality" type="range" min="10" max="95" class="w-full accent-teal-700" />
          </div>
        </div>

        <div>
          <label class="label">{{ t('compress.resizeLabel') }}</label>
          <select v-model.number="maxDim" class="input">
            <option :value="0">{{ t('compress.resizeOriginal') }}</option>
            <option :value="1920">{{ t('compress.resize1920') }}</option>
            <option :value="1600">{{ t('compress.resize1600') }}</option>
            <option :value="1280">{{ t('compress.resize1280') }}</option>
            <option :value="800">{{ t('compress.resize800') }}</option>
          </select>
        </div>

        <div class="flex gap-2 border-t border-stone-200 pt-3 dark:border-stone-800">
          <input v-model="presetName" class="input" :placeholder="t('compress.savePresetPlaceholder')" maxlength="40" />
          <button class="btn-ghost shrink-0" @click="savePreset">{{ t('common.save') }}</button>
        </div>
      </div>

      <p class="soft-note">
        {{ t('compress.privacyNote') }}
      </p>
    </section>

    <section class="space-y-3.5">
      <DropZone
        :label="t('compress.dropLabel', { maxFiles: limits.maxFiles, maxMb: limits.maxMb })"
        :hint="t('compress.dropHint')"
        :show-steps="!items.length"
        :steps="[t('compress.step1'), t('compress.step2'), t('compress.step3')]"
        @files="onFiles"
      />

      <div v-if="items.length" class="flex flex-wrap items-center gap-2">
        <button class="btn-primary" :disabled="running" @click="start">
          {{ running ? t('compress.processingBtn', { done: progress.done, total: progress.total }) : t('compress.startBtn', { count: items.length }) }}
        </button>
        <button v-if="doneItems.length" class="btn-ghost" @click="downloadZip">{{ t('common.downloadAllZip') }}</button>
        <button v-if="doneItems.length" class="btn-ghost" @click="toPdf(doneItems)">{{ t('common.sendToPdf') }}</button>
        <button class="btn-danger" :disabled="running" @click="clear">{{ t('common.clear') }}</button>
      </div>

      <ProgressBar :active="prog.active.value" :percent="prog.percent.value" :label="prog.label.value" :done="prog.done.value" />

      <div v-if="summary" class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-xs text-teal-900 dark:border-teal-900 dark:bg-teal-950/50 dark:text-teal-200">
        <span><b>{{ t('compress.summaryCount', { count: summary.count }) }}</b> {{ fmtBytes(summary.inB) }} → <b>{{ fmtBytes(summary.outB) }}</b></span>
        <span>{{ t('compress.summarySaved') }} <b>{{ fmtBytes(summary.savedB) }} ({{ summary.pct }}%)</b></span>
        <span class="ml-auto">{{ t('compress.summaryAvg', { ms: summary.avgMs }) }}</span>
      </div>

      <ResultList :items="items" @remove="remove" @download="downloadOne" @to-pdf="(it) => toPdf([it])" />
    </section>
  </div>
</template>
