<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { db, clearHistory, getSettings, saveSettings } from '../lib/db'
import { fmtBytes } from '../lib/files'
import { useUi } from '../stores/app'
import { useI18n } from '../i18n'
import type { HistoryEntry, ModuleType } from '../types/localdoc'

const { t } = useI18n()
const ui = useUi()
const jobs = ref<HistoryEntry[]>([])
const saveHistory = ref<boolean>(true)

function moduleLabel(type: ModuleType | string): string {
  const key = `history.modules.${type}`
  const label = t(key)
  return label === key ? type : label
}

async function load(): Promise<void> {
  jobs.value = (await db.all('processing_jobs')).sort((a, b) => b.created_at - a.created_at)
  const s = await getSettings()
  saveHistory.value = s.save_local_history !== false
}
onMounted(load)

async function toggle(): Promise<void> {
  await saveSettings({ save_local_history: saveHistory.value })
}
async function wipe(): Promise<void> {
  if (!confirm(t('history.confirmClear'))) return
  await clearHistory()
  jobs.value = []
  ui.toast(t('history.clearedToast'), 'success')
}
const totalSaved = (): number => jobs.value.reduce((s, j) => s + Math.max(0, j.total_input_bytes - j.total_output_bytes), 0)
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-stone-950/50 backdrop-blur-[1px]" @click.self="ui.historyOpen = false">
    <aside class="h-full w-full max-w-md space-y-4 overflow-y-auto bg-[#F8F7F4] p-5 shadow-xl dark:bg-[#141413]">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">{{ t('history.title') }}</h2>
        <button class="btn-ghost" @click="ui.historyOpen = false">{{ t('common.close') }}</button>
      </div>
      <p class="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
        {{ t('history.descBefore') }}<b>{{ t('history.descBold') }}</b>{{ t('history.descAfter') }}
      </p>
      <label class="flex items-center gap-2 text-sm"><input v-model="saveHistory" type="checkbox" class="accent-teal-700" @change="toggle" /> {{ t('history.saveToggle') }}</label>
      <div class="card text-center">
        <p class="text-xs text-stone-500 dark:text-stone-400">{{ t('history.totalSaved') }}</p>
        <p class="mt-1 text-2xl font-bold text-teal-700 dark:text-teal-400">{{ fmtBytes(totalSaved()) }}</p>
      </div>
      <ul class="space-y-2 text-xs">
        <li v-for="j in jobs" :key="j.id" class="flex justify-between rounded-xl border border-stone-200 bg-white px-3.5 py-2.5 dark:border-stone-800 dark:bg-[#1C1B19]">
          <span class="font-medium">{{ moduleLabel(j.module_type) }} · {{ j.file_count }} {{ t('common.filesUnit') }}</span>
          <span class="text-stone-500">{{ fmtBytes(j.total_input_bytes) }} → {{ fmtBytes(j.total_output_bytes) }} · {{ j.duration_ms }} ms</span>
        </li>
        <li v-if="!jobs.length" class="py-8 text-center text-stone-400">{{ t('history.empty') }}</li>
      </ul>
      <button class="btn-danger w-full border border-rose-200 dark:border-rose-900" @click="wipe">{{ t('history.clearAllBtn') }}</button>
    </aside>
  </div>
</template>
