import { defineStore } from 'pinia'
import { ref } from 'vue'
import { uid } from '../lib/db'

/** In-memory bridge between tabs ("Kirim ke Foto -> PDF"). Cleared on reload, never persisted. */
export const useStaged = defineStore('staged', () => {
  const items = ref([])
  function add(entries, target = 'img_to_pdf') {
    for (const e of entries) items.value.push({ id: uid(), target, name: e.name, blob: e.blob })
  }
  function take(target = 'img_to_pdf') {
    const mine = items.value.filter((i) => i.target === target)
    items.value = items.value.filter((i) => i.target !== target)
    return mine
  }
  const count = (target = 'img_to_pdf') => items.value.filter((i) => i.target === target).length
  function clear() {
    items.value = []
  }
  return { items, add, take, count, clear }
})

export const useUi = defineStore('ui', () => {
  const tab = ref('compress')
  const toasts = ref([])
  const benchmarkOpen = ref(false)
  const historyOpen = ref(false)
  function toast(message, kind = 'info') {
    const id = uid()
    toasts.value.push({ id, message, kind })
    setTimeout(() => (toasts.value = toasts.value.filter((t) => t.id !== id)), kind === 'error' ? 7000 : 4500)
  }
  return { tab, toasts, toast, benchmarkOpen, historyOpen }
})
