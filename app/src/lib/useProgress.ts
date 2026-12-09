import { ref, onBeforeUnmount } from 'vue'
import { t } from '../i18n'

/**
 * Smooth 1% -> 100% animated progress controller.
 * Supports both stepped real progress (multi-file / multi-page) and smooth eased
 * interpolation during single opaque WASM calls, snapping cleanly to 100% on finish.
 */
export function useProgress() {
  const active = ref<boolean>(false)
  const percent = ref<number>(0)
  const label = ref<string>('')
  const done = ref<boolean>(false)

  let creepTimer: ReturnType<typeof setInterval> | null = null
  let hideTimer: ReturnType<typeof setTimeout> | null = null

  function clearTimers(): void {
    if (creepTimer !== null) clearInterval(creepTimer)
    if (hideTimer !== null) clearTimeout(hideTimer)
    creepTimer = null
    hideTimer = null
  }

  /** Start from 1% and optionally creep toward `autoCap`% until real updates or finish(). */
  function start(text: string = t('common.processing'), autoCap = 0): void {
    clearTimers()
    active.value = true
    done.value = false
    percent.value = 1
    label.value = text
    if (autoCap > 1) {
      creepTimer = setInterval(() => {
        if (percent.value < autoCap) {
          const step = Math.max(0.6, (autoCap - percent.value) * 0.14)
          percent.value = Math.min(autoCap, +(percent.value + step).toFixed(1))
        }
      }, 90)
    }
  }

  /** Set explicit progress between 1% and 99% (never jumps backward while active). */
  function set(pct: number, text?: string): void {
    if (!active.value) active.value = true
    done.value = false
    const clamped = Math.max(1, Math.min(99, Math.round(pct)))
    if (clamped > percent.value) percent.value = clamped
    if (text !== undefined) label.value = text
  }

  /** Smoothly creep from current % toward a phase ceiling (e.g., during final WASM assembly). */
  function phase(fromPct: number, toPct: number, text?: string): void {
    if (creepTimer !== null) clearInterval(creepTimer)
    set(fromPct, text)
    creepTimer = setInterval(() => {
      if (percent.value < toPct) {
        const step = Math.max(0.6, (toPct - percent.value) * 0.16)
        percent.value = Math.min(toPct, +(percent.value + step).toFixed(1))
      }
    }, 85)
  }

  /** Snap to 100%, hold briefly so user sees completion, then hide. */
  function finish(text: string = t('common.done')): void {
    clearTimers()
    percent.value = 100
    done.value = true
    label.value = text
    hideTimer = setTimeout(() => {
      active.value = false
      done.value = false
      percent.value = 0
      label.value = ''
    }, 1100)
  }

  function reset(): void {
    clearTimers()
    active.value = false
    done.value = false
    percent.value = 0
    label.value = ''
  }

  onBeforeUnmount(clearTimers)
  return { active, percent, label, done, start, set, phase, finish, reset }
}
