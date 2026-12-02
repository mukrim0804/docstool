import { ref, onBeforeUnmount } from 'vue'
import { uid } from './db'

/** Shared batch state for image tabs: list of items + concurrent processing + URL cleanup. */
export function useBatch() {
  const items = ref([])
  const running = ref(false)
  const progress = ref({ done: 0, total: 0 })

  function add(files) {
    for (const file of files) {
      items.value.push({
        id: uid(),
        file,
        name: file.name,
        origSize: file.size,
        origUrl: URL.createObjectURL(file),
        status: 'queued',
        error: '',
        result: null,
      })
    }
  }

  function revokeResult(it) {
    if (it.result?.url) URL.revokeObjectURL(it.result.url)
    it.result = null
  }

  function remove(id) {
    const it = items.value.find((i) => i.id === id)
    if (!it) return
    URL.revokeObjectURL(it.origUrl)
    revokeResult(it)
    items.value = items.value.filter((i) => i.id !== id)
  }

  function clear() {
    for (const it of items.value) {
      URL.revokeObjectURL(it.origUrl)
      revokeResult(it)
    }
    items.value = []
    progress.value = { done: 0, total: 0 }
  }

  /** run(item) must resolve to a result object (with .url) or throw. Concurrency 2. */
  async function runAll(run, concurrency = 2, onProgress) {
    const todo = items.value.filter((i) => i.status !== 'working')
    running.value = true
    progress.value = { done: 0, total: todo.length }
    let cursor = 0
    const worker = async () => {
      while (cursor < todo.length) {
        const it = todo[cursor++]
        revokeResult(it)
        it.status = 'working'
        it.error = ''
        try {
          it.result = await run(it)
          it.status = 'done'
        } catch (e) {
          it.status = 'error'
          it.error = e.message || String(e)
        }
        progress.value.done++
        if (onProgress) onProgress(progress.value.done, progress.value.total)
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))
    running.value = false
  }

  onBeforeUnmount(clear)
  return { items, running, progress, add, remove, clear, runAll, revokeResult }
}
