<script setup lang="ts">
import { ref, computed, KeepAlive, onMounted, onBeforeUnmount, type Component } from 'vue'
import CompressTab from './components/CompressTab.vue'
import WatermarkTab from './components/WatermarkTab.vue'
import ImageToPdfTab from './components/ImageToPdfTab.vue'
import ManagePdfTab from './components/ManagePdfTab.vue'
import ConvertDocTab from './components/ConvertDocTab.vue'
import BenchmarkPanel from './components/BenchmarkPanel.vue'
import HistoryPanel from './components/HistoryPanel.vue'
import { saveSettings } from './lib/db'
import { useStaged, useUi } from './stores/app'
import { useI18n } from './i18n'
import type { ThemeMode, ToolTabId } from './types/localdoc'

interface TabDefinition {
  id: ToolTabId
  label: string
  sub: string
  comp: Component
}

const { locale, t, toggleLocale } = useI18n()
const ui = useUi()
const staged = useStaged()
const tabs = computed<TabDefinition[]>(() => [
  { id: 'compress', label: t('tabs.compress.label'), sub: t('tabs.compress.sub'), comp: CompressTab },
  { id: 'watermark', label: t('tabs.watermark.label'), sub: t('tabs.watermark.sub'), comp: WatermarkTab },
  { id: 'pdf', label: t('tabs.pdf.label'), sub: t('tabs.pdf.sub'), comp: ImageToPdfTab },
  { id: 'manage', label: t('tabs.manage.label'), sub: t('tabs.manage.sub'), comp: ManagePdfTab },
  { id: 'convert', label: t('tabs.convert.label'), sub: t('tabs.convert.sub'), comp: ConvertDocTab },
])

const activeTabComp = computed<Component>(() => {
  const found = tabs.value.find((tab) => tab.id === ui.tab)
  return found ? found.comp : CompressTab
})

const iconUrl = `${import.meta.env.BASE_URL}icon.svg`
const initialTheme = (): ThemeMode => {
  try {
    const parsed = JSON.parse(localStorage.getItem('localdoc-theme') || '"system"')
    if (parsed === 'light' || parsed === 'dark' || parsed === 'system') return parsed
  } catch {}
  return 'system'
}
const theme = ref<ThemeMode>(initialTheme())
const nextThemeMap: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dark', dark: 'system' }
const themeKeyMap: Record<ThemeMode, string> = {
  system: 'header.themeSystem',
  light: 'header.themeLight',
  dark: 'header.themeDark',
}

function cycleTheme(): void {
  theme.value = nextThemeMap[theme.value]
  localStorage.setItem('localdoc-theme', JSON.stringify(theme.value))
  void saveSettings({ theme: theme.value })
  const dark = theme.value === 'dark' || (theme.value === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
}
const themeLabel = computed(() => t(themeKeyMap[theme.value] || 'header.themeSystem'))
const shieldOpen = ref<boolean>(false)
const online = ref<boolean>(navigator.onLine)
const onOnline = () => (online.value = true)
const onOffline = () => (online.value = false)
onMounted(() => {
  addEventListener('online', onOnline)
  addEventListener('offline', onOffline)
})
onBeforeUnmount(() => {
  removeEventListener('online', onOnline)
  removeEventListener('offline', onOffline)
})
</script>

<template>
  <div class="mx-auto min-h-screen max-w-6xl px-3.5 pb-16 sm:px-6">
    <header class="flex flex-wrap items-center gap-3 py-5">
      <div class="flex items-center gap-2.5">
        <img :src="iconUrl" class="h-10 w-10 rounded-xl shadow-xs" :alt="t('header.logoAlt')" />
        <div>
          <h1 class="text-lg font-bold tracking-tight text-stone-900 dark:text-stone-100">LocalDoc</h1>
          <p class="hidden text-xs text-stone-500 sm:block dark:text-stone-400">{{ t('header.subtitle') }}</p>
        </div>
      </div>

      <div class="ml-auto flex flex-wrap items-center gap-2">
        <button
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-teal-200 bg-teal-50/90 px-3 py-1.5 text-xs font-medium text-teal-800 transition hover:bg-teal-100/80 dark:border-teal-900 dark:bg-teal-950/60 dark:text-teal-300"
          @click="shieldOpen = !shieldOpen"
        >
          <span class="h-2 w-2 rounded-full bg-emerald-500" />
          {{ t('header.shieldBadge') }}<span class="hidden md:inline"> · {{ t('header.shieldUploaded') }} · {{ online ? t('header.onlineReady') : t('header.offlineMode') }}</span>
        </button>

        <button class="btn-ghost text-xs!" @click="ui.historyOpen = true">{{ t('header.history') }}</button>
        <button class="btn-ghost text-xs!" @click="ui.benchmarkOpen = true">{{ t('header.benchmark') }}</button>

        <button
          type="button"
          class="btn-ghost gap-1! px-2.5! text-xs! font-semibold tracking-wide"
          :aria-label="t('header.langSwitchAria')"
          @click="toggleLocale"
        >
          <span :class="locale === 'id' ? 'font-bold text-teal-700 dark:text-teal-400' : 'text-stone-400 dark:text-stone-500'">ID</span>
          <span class="text-stone-300 dark:text-stone-600">/</span>
          <span :class="locale === 'en' ? 'font-bold text-teal-700 dark:text-teal-400' : 'text-stone-400 dark:text-stone-500'">EN</span>
        </button>

        <button class="btn-ghost text-xs!" :aria-label="t('header.themeAria', { label: themeLabel })" @click="cycleTheme">
          <svg v-if="theme === 'light'" class="h-4 w-4 text-amber-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="4" /><path stroke-linecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
          </svg>
          <svg v-else-if="theme === 'dark'" class="h-4 w-4 text-teal-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
          <svg v-else class="h-4 w-4 text-stone-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <rect x="3" y="4" width="18" height="12" rx="2" /><path stroke-linecap="round" d="M8 20h8M12 16v4" />
          </svg>
          <span class="hidden sm:inline">{{ themeLabel }}</span>
        </button>
      </div>
    </header>

    <div v-if="shieldOpen" class="card mb-4 border-teal-200 bg-teal-50/50 text-sm dark:border-teal-900 dark:bg-teal-950/30">
      <div class="flex items-start justify-between gap-2">
        <div>
          <p class="font-semibold text-teal-900 dark:text-teal-200">{{ t('shield.title') }}</p>
          <p class="mt-1 text-xs leading-relaxed text-stone-600 dark:text-stone-300">
            {{ t('shield.descBefore') }}<b>Rust WebAssembly</b>{{ t('shield.descAfter') }}
          </p>
        </div>
        <button class="btn-ghost min-h-0! px-2! py-1! text-xs!" @click="shieldOpen = false">{{ t('common.close') }}</button>
      </div>
      <ol class="mt-2 list-decimal space-y-0.5 pl-5 text-xs text-stone-600 dark:text-stone-300">
        <li>
          {{ t('shield.step1Before') }}<kbd class="rounded border border-stone-300 px-1 text-[11px] dark:border-stone-700">F12</kbd>{{ t('shield.step1Mid') }}<b>Network</b>{{ t('shield.step1After') }}
        </li>
        <li>{{ t('shield.step2') }}</li>
      </ol>
    </div>

    <!-- 5-Tool Icon Navigation -->
    <nav class="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" role="tablist">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        role="tab"
        :aria-selected="ui.tab === tab.id"
        class="relative flex cursor-pointer items-center gap-3 rounded-2xl border p-3 text-left transition"
        :class="
          ui.tab === tab.id
            ? 'border-teal-700 bg-teal-700 text-white shadow-sm dark:border-teal-500 dark:bg-teal-600'
            : 'border-stone-200/90 bg-white text-stone-700 hover:border-teal-300 hover:bg-stone-50/70 dark:border-stone-800 dark:bg-[#1C1B19] dark:text-stone-200 dark:hover:border-teal-800'
        "
        @click="ui.tab = tab.id"
      >
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
          :class="ui.tab === tab.id ? 'bg-white/15 text-white' : 'bg-stone-100 text-teal-700 dark:bg-stone-800 dark:text-teal-400'"
        >
          <!-- Compress icon -->
          <svg v-if="tab.id === 'compress'" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
            <rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="8.5" cy="10" r="1.5" /><path stroke-linecap="round" stroke-linejoin="round" d="m21 15-4.5-4.5L9 18" />
          </svg>
          <!-- Watermark / Shield icon -->
          <svg v-else-if="tab.id === 'watermark'" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3z" /><path stroke-linecap="round" stroke-linejoin="round" d="m9 12 2 2 4-4" />
          </svg>
          <!-- Photo to PDF icon -->
          <svg v-else-if="tab.id === 'pdf'" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" /><path stroke-linecap="round" stroke-linejoin="round" d="M14 3v5h5M9 14h6M12 11v6" />
          </svg>
          <!-- Manage PDF icon -->
          <svg v-else-if="tab.id === 'manage'" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
            <rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" />
          </svg>
          <!-- Convert icon -->
          <svg v-else class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h10m0 0-3-3m3 3-3 3M17 17H7m0 0 3 3m-3-3 3-3" />
          </svg>
        </div>

        <div class="min-w-0">
          <p class="truncate text-sm font-semibold leading-tight">{{ tab.label }}</p>
          <p class="truncate text-[11px]" :class="ui.tab === tab.id ? 'text-teal-100' : 'text-stone-500 dark:text-stone-400'">{{ tab.sub }}</p>
        </div>

        <span
          v-if="tab.id === 'pdf' && staged.count()"
          class="absolute right-2 top-2 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-stone-900"
        >
          {{ staged.count() }}
        </span>
      </button>
    </nav>

    <main>
      <KeepAlive>
        <component :is="activeTabComp" />
      </KeepAlive>
    </main>

    <footer class="mt-12 border-t border-stone-200/80 pt-5 text-center text-xs text-stone-400 dark:border-stone-800 dark:text-stone-500">
      {{ t('footer') }}
    </footer>

    <BenchmarkPanel v-if="ui.benchmarkOpen" />
    <HistoryPanel v-if="ui.historyOpen" />

    <div class="pointer-events-none fixed inset-x-0 bottom-5 z-60 flex flex-col items-center gap-2 px-3">
      <div
        v-for="toastItem in ui.toasts"
        :key="toastItem.id"
        class="pointer-events-auto max-w-lg rounded-xl px-4 py-2.5 text-sm font-medium text-white shadow-lg"
        :class="toastItem.kind === 'error' ? 'bg-rose-600' : toastItem.kind === 'success' ? 'bg-teal-700' : 'bg-stone-800'"
      >
        {{ toastItem.message }}
      </div>
    </div>
  </div>
</template>
