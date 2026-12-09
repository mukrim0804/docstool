<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from '../i18n'

const { t } = useI18n()
defineProps<{
  before: string
  after: string
}>()
const pos = ref<number>(50)
const box = ref<HTMLDivElement | null>(null)
let dragging = false

function setFrom(e: MouseEvent | TouchEvent): void {
  if (!box.value) return
  const r = box.value.getBoundingClientRect()
  const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
  const x = clientX - r.left
  pos.value = Math.min(100, Math.max(0, (x / r.width) * 100))
}
function down(e: MouseEvent | TouchEvent): void {
  dragging = true
  setFrom(e)
}
function move(e: MouseEvent | TouchEvent): void {
  if (dragging) setFrom(e)
}
function up(): void {
  dragging = false
}
</script>

<template>
  <div
    ref="box"
    class="relative max-h-[70vh] w-full select-none overflow-hidden rounded-xl bg-stone-200 dark:bg-stone-800"
    style="touch-action: none"
    @mousedown="down"
    @mousemove="move"
    @mouseup="up"
    @mouseleave="up"
    @touchstart.passive="down"
    @touchmove.passive="move"
    @touchend="up"
  >
    <img :src="after" class="block max-h-[70vh] w-full object-contain" draggable="false" :alt="t('slider.result')" />
    <div class="absolute inset-0 overflow-hidden" :style="{ clipPath: `inset(0 ${100 - pos}% 0 0)` }">
      <img :src="before" class="block max-h-[70vh] w-full object-contain" draggable="false" :alt="t('slider.original')" />
    </div>
    <div class="absolute inset-y-0 w-0.5 bg-white shadow" :style="{ left: pos + '%' }">
      <div class="absolute top-1/2 -ml-4 -mt-4 flex h-8 w-8 items-center justify-center rounded-full bg-white text-xs font-bold text-teal-700 shadow">
        ⇆
      </div>
    </div>
    <span class="absolute left-2.5 top-2.5 rounded-lg bg-stone-900/70 px-2.5 py-0.5 text-xs font-medium text-white">{{ t('slider.original') }}</span>
    <span class="absolute right-2.5 top-2.5 rounded-lg bg-teal-700/90 px-2.5 py-0.5 text-xs font-medium text-white">{{ t('slider.result') }}</span>
  </div>
</template>
