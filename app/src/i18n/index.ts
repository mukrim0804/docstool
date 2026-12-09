import { ref } from 'vue'
import type { Locale } from '../types/localdoc'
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

type DeepStringRecord<T> = {
  [K in keyof T]: T[K] extends string ? string : DeepStringRecord<T[K]>
}

// Compile-time bidirectional key parity guarantee between id.ts and en.ts
const _idParityCheck: DeepStringRecord<typeof en> = id
const _enParityCheck: DeepStringRecord<typeof id> = en
void _idParityCheck
void _enParityCheck

export type MessageDictionary = DeepStringRecord<typeof id>

export const messages: Record<Locale, MessageDictionary> = { id, en }

export type TranslationParams = Record<string, string | number | undefined>

function lookup(dict: unknown, key: string): string | undefined {
  const parts = String(key).split('.')
  let cur: unknown = dict
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return typeof cur === 'string' ? cur : undefined
}

export const locale = ref<Locale>(resolveInitialLocale())

export function t(key: string, params?: TranslationParams): string {
  const dict = messages[locale.value] || messages[DEFAULT_LOCALE]
  let str = lookup(dict, key)
  if (str === undefined) str = lookup(messages[DEFAULT_LOCALE], key)
  if (str === undefined) return key
  if (!params) return str
  return str.replace(/\{(\w+)\}/g, (_, k: string) => (params[k] !== undefined ? String(params[k]) : `{${k}}`))
}

export function applyDocumentLocale(loc: Locale | string = locale.value): void {
  if (typeof document === 'undefined') return
  const valid = normalizeLocale(loc) || DEFAULT_LOCALE
  document.documentElement.lang = valid
  const dict = messages[valid] || messages[DEFAULT_LOCALE]
  if (dict?.meta?.title) document.title = dict.meta.title
  const desc = document.querySelector('meta[name="description"]')
  if (desc && dict?.meta?.description) desc.setAttribute('content', dict.meta.description)
}

export function setLocale(next: Locale | string): Locale {
  const valid = persistLocale(next)
  if (!valid) return locale.value
  locale.value = valid
  applyDocumentLocale(valid)
  return valid
}

export function toggleLocale(): Locale {
  return setLocale(locale.value === 'id' ? 'en' : 'id')
}

export function syncLocaleFromCookie(): Locale {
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
export function initLocaleSync(): void {
  applyDocumentLocale(locale.value)
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return
  listenersAttached = true

  const onVisibleOrFocus = () => {
    if (document.visibilityState === 'hidden') return
    syncLocaleFromCookie()
  }
  window.addEventListener('focus', onVisibleOrFocus)
  document.addEventListener('visibilitychange', onVisibleOrFocus)
  window.addEventListener('storage', (e: StorageEvent) => {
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
