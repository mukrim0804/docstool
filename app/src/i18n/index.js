import { ref } from 'vue'
import id from './id'
import en from './en'
import {
  DEFAULT_LOCALE,
  LOCALE_KEY,
  normalizeLocale,
  persistLocale,
  readCookieLocale,
  resolveInitialLocale,
  writeStoredLocale,
} from './localeSync'

export const messages = { id, en }

function lookup(dict, key) {
  const parts = String(key).split('.')
  let cur = dict
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined
    cur = cur[p]
  }
  return typeof cur === 'string' ? cur : undefined
}

export const locale = ref(resolveInitialLocale())

export function t(key, params) {
  const dict = messages[locale.value] || messages[DEFAULT_LOCALE]
  let str = lookup(dict, key)
  if (str === undefined) str = lookup(messages[DEFAULT_LOCALE], key)
  if (str === undefined) return key
  if (!params) return str
  return str.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined ? String(params[k]) : `{${k}}`))
}

export function applyDocumentLocale(loc = locale.value) {
  if (typeof document === 'undefined') return
  const valid = normalizeLocale(loc) || DEFAULT_LOCALE
  document.documentElement.lang = valid
  const dict = messages[valid] || messages[DEFAULT_LOCALE]
  if (dict?.meta?.title) document.title = dict.meta.title
  const desc = document.querySelector('meta[name="description"]')
  if (desc && dict?.meta?.description) desc.setAttribute('content', dict.meta.description)
}

export function setLocale(next) {
  const valid = persistLocale(next)
  if (!valid) return locale.value
  locale.value = valid
  applyDocumentLocale(valid)
  return valid
}

export function toggleLocale() {
  return setLocale(locale.value === 'id' ? 'en' : 'id')
}

export function syncLocaleFromCookie() {
  if (typeof document === 'undefined') return locale.value
  const fromCookie = readCookieLocale(document.cookie)
  if (fromCookie && fromCookie !== locale.value) {
    locale.value = fromCookie
    try {
      writeStoredLocale(fromCookie, localStorage)
    } catch {}
    applyDocumentLocale(fromCookie)
  }
  return locale.value
}

let listenersAttached = false
export function initLocaleSync() {
  applyDocumentLocale(locale.value)
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return
  listenersAttached = true

  const onVisibleOrFocus = () => {
    if (document.visibilityState === 'hidden') return
    syncLocaleFromCookie()
  }
  window.addEventListener('focus', onVisibleOrFocus)
  document.addEventListener('visibilitychange', onVisibleOrFocus)
  window.addEventListener('storage', (e) => {
    if (e.key !== LOCALE_KEY) return
    const next = normalizeLocale(e.newValue)
    if (next && next !== locale.value) {
      locale.value = next
      applyDocumentLocale(next)
    }
  })
}

export function useI18n() {
  return { locale, t, setLocale, toggleLocale }
}
