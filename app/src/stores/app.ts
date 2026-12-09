import { defineStore } from 'pinia'
import { ref } from 'vue'
import { uid } from '../lib/db'
import type { StagedEntry, StagedItem, StagedTarget, ToastItem, ToastKind, ToolTabId } from '../types/localdoc'

/** In-memory bridge between tabs ("Kirim ke Foto -> PDF"). Cleared on reload, never persisted. */
export const useStaged = defineStore('staged', () => {
  const items = ref<StagedItem[]>([])
  function add(entries: StagedEntry[], target: StagedTarget = 'img_to_pdf'): void {
    for (const e of entries) items.value.push({ id: uid(), target, name: e.name, blob: e.blob })
  }
  function take(target: StagedTarget = 'img_to_pdf'): StagedItem[] {
    const mine = items.value.filter((i) => i.target === target)
    items.value = items.value.filter((i) => i.target !== target)
    return mine
  }
  const count = (target: StagedTarget = 'img_to_pdf'): number => items.value.filter((i) => i.target === target).length
  function clear(): void {
    items.value = []
  }
  return { items, add, take, count, clear }
})

export const useUi = defineStore('ui', () => {
  const tab = ref<ToolTabId>('compress')
  const toasts = ref<ToastItem[]>([])
  const benchmarkOpen = ref<boolean>(false)
  const historyOpen = ref<boolean>(false)
  function toast(message: string, kind: ToastKind = 'info'): void {
    const id = uid()
    toasts.value.push({ id, message, kind })
    setTimeout(() => (toasts.value = toasts.value.filter((t) => t.id !== id)), kind === 'error' ? 7000 : 4500)
  }
  return { tab, toasts, toast, benchmarkOpen, historyOpen }
})
