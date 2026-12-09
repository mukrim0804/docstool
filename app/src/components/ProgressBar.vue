<script setup lang="ts">
import { useI18n } from '../i18n'

const { t } = useI18n()
withDefaults(
  defineProps<{
    active: boolean
    percent?: number
    label?: string
    done?: boolean
  }>(),
  {
    percent: 0,
    label: '',
    done: false,
  },
)
</script>

<template>
  <Transition
    enter-active-class="transition duration-200 ease-out"
    enter-from-class="opacity-0 -translate-y-1"
    enter-to-class="opacity-100 translate-y-0"
    leave-active-class="transition duration-300 ease-in"
    leave-from-class="opacity-100"
    leave-to-class="opacity-0"
  >
    <div
      v-if="active"
      class="rounded-2xl border border-stone-200 bg-white p-3.5 shadow-xs dark:border-stone-800 dark:bg-[#1C1B19]"
      role="progressbar"
      :aria-valuenow="Math.round(percent)"
      aria-valuemin="0"
      aria-valuemax="100"
    >
      <div class="mb-2 flex items-center justify-between gap-2 text-xs font-medium">
        <span class="truncate text-stone-700 dark:text-stone-200">{{ label || t('common.processing') }}</span>
        <span
          class="shrink-0 tabular-nums font-bold"
          :class="done ? 'text-emerald-600 dark:text-emerald-400' : 'text-teal-700 dark:text-teal-400'"
        >
          {{ Math.round(percent) }}%
        </span>
      </div>
      <div class="h-2.5 w-full overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800">
        <div
          class="h-full rounded-full transition-[width] duration-200 ease-out"
          :class="done ? 'bg-emerald-600' : 'progress-stripes bg-teal-600'"
          :style="{ width: Math.max(1, Math.min(100, percent)) + '%' }"
        />
      </div>
    </div>
  </Transition>
</template>
