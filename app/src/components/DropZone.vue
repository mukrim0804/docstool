<script setup lang="ts">
import { ref, computed } from 'vue'
import { useI18n } from '../i18n'

const { t } = useI18n()
const props = withDefaults(
  defineProps<{
    accept?: string
    multiple?: boolean
    label?: string
    hint?: string
    showSteps?: boolean
    steps?: string[] | null
  }>(),
  {
    accept: 'image/*',
    multiple: true,
    label: '',
    hint: '',
    showSteps: false,
    steps: null,
  },
)
const emit = defineEmits<{
  files: [files: File[]]
}>()
const input = ref<HTMLInputElement | null>(null)
const over = ref<boolean>(false)

const resolvedLabel = computed(() => props.label || t('dropzone.defaultLabel'))
const resolvedHint = computed(() => props.hint || t('dropzone.defaultHint'))
const resolvedSteps = computed<string[]>(
  () => props.steps ?? [t('dropzone.defaultStep1'), t('dropzone.defaultStep2'), t('dropzone.defaultStep3')],
)

function pick(list: FileList | File[]): void {
  const files = Array.from(list)
  if (files.length) emit('files', props.multiple ? files : files.slice(0, 1))
}
function onDrop(e: DragEvent): void {
  over.value = false
  pick(e.dataTransfer?.files || [])
}
function onChange(e: Event): void {
  const target = e.target as HTMLInputElement
  pick(target.files || [])
  target.value = ''
}
</script>

<template>
  <div
    class="group flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-stone-300 bg-white px-5 py-8 text-center transition hover:border-teal-600 hover:bg-teal-50/40 dark:border-stone-700 dark:bg-[#1C1B19] dark:hover:border-teal-500 dark:hover:bg-teal-950/20"
    :class="{ 'border-teal-600 bg-teal-50/70 dark:border-teal-500 dark:bg-teal-950/30': over }"
    role="button"
    tabindex="0"
    @click="input?.click()"
    @keydown.enter.prevent="input?.click()"
    @dragover.prevent="over = true"
    @dragleave.prevent="over = false"
    @drop.prevent="onDrop"
  >
    <div class="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-teal-50 text-teal-700 transition group-hover:scale-105 dark:bg-teal-950/60 dark:text-teal-400">
      <svg class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
        <path stroke-linecap="round" stroke-linejoin="round" d="M12 16V4m0 0-4 4m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
      </svg>
    </div>
    <p class="text-sm font-semibold text-stone-800 dark:text-stone-100">{{ resolvedLabel }}</p>
    <p class="mt-1 text-xs text-stone-500 dark:text-stone-400">{{ resolvedHint }}</p>

    <div v-if="showSteps && resolvedSteps.length" class="mt-4 flex flex-wrap items-center justify-center gap-2 text-[11px] text-stone-500 dark:text-stone-400">
      <template v-for="(s, i) in resolvedSteps" :key="i">
        <span class="rounded-full bg-stone-100 px-2.5 py-1 font-medium dark:bg-stone-800">{{ s }}</span>
        <span v-if="i < resolvedSteps.length - 1" class="text-stone-300 dark:text-stone-600">→</span>
      </template>
    </div>

    <input ref="input" type="file" class="hidden" :accept="accept" :multiple="multiple" @change="onChange" />
  </div>
</template>
