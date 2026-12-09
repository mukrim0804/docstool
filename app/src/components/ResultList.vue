<script setup lang="ts">
import { ref } from 'vue'
import { fmtBytes, sizeDelta } from '../lib/files'
import BeforeAfterSlider from './BeforeAfterSlider.vue'
import { useI18n } from '../i18n'
import type { BatchItem, ProcessResult } from '../types/localdoc'

const { t } = useI18n()
defineProps<{
  items: BatchItem<ProcessResult>[]
}>()
const emit = defineEmits<{
  remove: [id: string]
  download: [item: BatchItem<ProcessResult>]
  'to-pdf': [item: BatchItem<ProcessResult>]
}>()
const compare = ref<BatchItem<ProcessResult> | null>(null)
</script>

<template>
  <ul class="space-y-2.5">
    <li
      v-for="it in items"
      :key="it.id"
      class="flex flex-col gap-3 rounded-2xl border border-stone-200/90 bg-white p-3.5 shadow-[0_1px_2px_rgba(28,25,23,0.03)] sm:flex-row sm:items-center dark:border-stone-800 dark:bg-[#1C1B19]"
    >
      <img :src="it.result?.url || it.origUrl" class="h-16 w-16 shrink-0 rounded-xl bg-stone-100 object-cover dark:bg-stone-800" alt="" />
      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-semibold text-stone-800 dark:text-stone-100" :title="it.name">{{ it.name }}</p>
        <p v-if="it.status === 'queued'" class="text-xs text-stone-500">{{ t('resultList.queued', { size: fmtBytes(it.origSize) }) }}</p>
        <p v-else-if="it.status === 'working'" class="text-xs font-medium text-teal-700 dark:text-teal-400">{{ t('resultList.working') }}</p>
        <p v-else-if="it.status === 'error'" class="text-xs text-rose-600">{{ it.error }}</p>
        <div v-else-if="it.result" class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
          <span>{{ fmtBytes(it.origSize) }} → <b class="text-stone-900 dark:text-stone-100">{{ fmtBytes(it.result.size) }}</b></span>
          <span
            v-if="sizeDelta(it.origSize, it.result.size).smaller"
            class="rounded-full bg-teal-50 px-2 py-0.5 font-semibold text-teal-700 dark:bg-teal-950 dark:text-teal-300"
          >
            {{ t('resultList.savedPct', { pct: sizeDelta(it.origSize, it.result.size).pct }) }}
          </span>
          <span
            v-else
            class="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300"
          >
            {{ t('resultList.largerPct', { pct: sizeDelta(it.origSize, it.result.size).pct }) }}
          </span>
          <span>{{ it.result.width }}×{{ it.result.height }}</span>
          <span v-if="it.result.format === 'jpeg'">Q{{ it.result.quality }}</span>
          <span>{{ it.result.ms }} ms</span>
          <span v-if="it.result.engine === 'canvas_fallback'" class="rounded-full bg-stone-100 px-2 py-0.5 text-stone-600 dark:bg-stone-800 dark:text-stone-300">{{ t('common.fallbackEngine') }}</span>
          <span class="text-teal-700 dark:text-teal-400">{{ t('resultList.gpsStripped') }}</span>
          <span v-if="it.result.targetMet === false" class="text-amber-600">{{ t('resultList.targetNotMet') }}</span>
        </div>
      </div>
      <div class="flex flex-wrap gap-1.5">
        <template v-if="it.status === 'done'">
          <button class="btn-ghost text-xs!" @click="compare = it">{{ t('resultList.compare') }}</button>
          <button class="btn-primary min-h-9.5! px-3.5! text-xs!" @click="emit('download', it)">{{ t('common.download') }}</button>
          <button class="btn-ghost text-xs!" @click="emit('to-pdf', it)">{{ t('resultList.toPdfShort') }}</button>
        </template>
        <button class="btn-danger px-2.5!" :aria-label="t('common.remove')" @click="emit('remove', it.id)">✕</button>
      </div>
    </li>

    <div v-if="compare && compare.result" class="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/75 p-4" @click.self="compare = null">
      <div class="w-full max-w-3xl rounded-2xl bg-white p-4 dark:bg-[#1C1B19]">
        <div class="mb-2.5 flex items-center justify-between">
          <p class="truncate text-sm font-semibold">{{ compare.name }}</p>
          <button class="btn-ghost" @click="compare = null">{{ t('common.close') }}</button>
        </div>
        <BeforeAfterSlider :before="compare.origUrl" :after="compare.result.url" />
      </div>
    </div>
  </ul>
</template>
