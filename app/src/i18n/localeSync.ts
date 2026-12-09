import type { Locale } from '../types/localdoc'

export const LOCALE_KEY = 'mukrim_lang'
export const COOKIE_NAME = 'mukrim_lang'
export const SHARED_DOMAIN = '.mukrim.my.id'
export const COOKIE_MAX_AGE = 31536000
export const SUPPORTED_LOCALES: readonly Locale[] = ['id', 'en'] as const
export const DEFAULT_LOCALE: Locale = 'id'

export interface LocaleStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface LocaleDocumentLike {
  cookie: string
}

export interface LocaleWindowLike {
  location?: {
    href?: string
    hostname?: string
    search?: string
  }
  history?: {
    state: unknown
    replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void
  }
}

export interface LocaleEnv {
  win: LocaleWindowLike | null
  doc: LocaleDocumentLike | null
  storage: LocaleStorageLike | null
}

export function normalizeLocale(value: unknown): Locale | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  return (SUPPORTED_LOCALES as readonly string[]).includes(v) ? (v as Locale) : null
}

export function shouldSetSharedDomain(hostname: string | null | undefined): boolean {
  if (!hostname) return false
  const host = String(hostname).trim().toLowerCase()
  return host === 'mukrim.my.id' || host.endsWith('.mukrim.my.id')
}

export function buildLocaleCookieString(locale: string, hostname = ''): string {
  const valid = normalizeLocale(locale) || DEFAULT_LOCALE
  let str = `${COOKIE_NAME}=${valid}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`
  if (shouldSetSharedDomain(hostname)) {
    str += `; domain=${SHARED_DOMAIN}`
  }
  return str
}

export function readQueryLocale(search: string | null | undefined): Locale | null {
  if (!search) return null
  try {
    const params = new URLSearchParams(search)
    return normalizeLocale(params.get('lang'))
  } catch {
    return null
  }
}

export function readCookieLocale(cookieString: string | null | undefined): Locale | null {
  if (!cookieString) return null
  const parts = String(cookieString).split(';')
  for (const part of parts) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key !== COOKIE_NAME) continue
    const rawVal = part.slice(idx + 1).trim()
    try {
      const decoded = decodeURIComponent(rawVal)
      const valid = normalizeLocale(decoded)
      if (valid) return valid
    } catch {
      const valid = normalizeLocale(rawVal)
      if (valid) return valid
    }
  }
  return null
}

export function readStoredLocale(storage: LocaleStorageLike | null | undefined): Locale | null {
  if (!storage) return null
  try {
    return normalizeLocale(storage.getItem(LOCALE_KEY))
  } catch {
    return null
  }
}

export function writeStoredLocale(locale: string, storage: LocaleStorageLike | null | undefined): boolean {
  const valid = normalizeLocale(locale)
  if (!valid || !storage) return false
  try {
    storage.setItem(LOCALE_KEY, valid)
    return true
  } catch {
    return false
  }
}

export function writeLocaleCookie(
  locale: string,
  doc: LocaleDocumentLike | null | undefined,
  hostname?: string,
): string | null {
  const valid = normalizeLocale(locale)
  if (!valid || !doc) return null
  const cookieStr = buildLocaleCookieString(valid, hostname)
  try {
    doc.cookie = cookieStr
  } catch {}
  return cookieStr
}

export function stripLangQueryParam(win: LocaleWindowLike | null | undefined): boolean {
  if (!win?.location?.href || !win?.history?.replaceState) return false
  try {
    const url = new URL(win.location.href)
    if (!url.searchParams.has('lang')) return false
    url.searchParams.delete('lang')
    const qs = url.searchParams.toString()
    const nextUrl = `${url.pathname}${qs ? `?${qs}` : ''}${url.hash || ''}`
    win.history.replaceState(win.history.state, '', nextUrl)
    return true
  } catch {
    return false
  }
}

function getDefaultEnv(): LocaleEnv {
  const win: LocaleWindowLike | null = typeof window !== 'undefined' ? window : null
  const doc: LocaleDocumentLike | null = typeof document !== 'undefined' ? document : null
  let storage: LocaleStorageLike | null = null
  try {
    storage = typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    storage = null
  }
  return { win, doc, storage }
}

/**
 * Resolve initial locale following strict cross-subdomain priority:
 * 1) ?lang=en|id query param (persists to cookie + localStorage, strips ONLY lang param)
 * 2) Shared cookie `mukrim_lang` (outranks localStorage for cross-subdomain sync)
 * 3) localStorage `mukrim_lang`
 * 4) Default 'id'
 */
export function resolveInitialLocale(env: LocaleEnv = getDefaultEnv()): Locale {
  const { win, doc, storage } = env
  const hostname = win?.location?.hostname || ''

  const fromQuery = readQueryLocale(win?.location?.search)
  if (fromQuery) {
    writeLocaleCookie(fromQuery, doc, hostname)
    writeStoredLocale(fromQuery, storage)
    stripLangQueryParam(win)
    return fromQuery
  }

  const fromCookie = readCookieLocale(doc?.cookie)
  if (fromCookie) {
    writeStoredLocale(fromCookie, storage)
    return fromCookie
  }

  const fromStorage = readStoredLocale(storage)
  if (fromStorage) {
    return fromStorage
  }

  return DEFAULT_LOCALE
}

/**
 * Persist explicit locale switch across cookie + localStorage and strip any ?lang= param.
 */
export function persistLocale(locale: string, env: LocaleEnv = getDefaultEnv()): Locale | null {
  const valid = normalizeLocale(locale)
  if (!valid) return null
  const { win, doc, storage } = env
  const hostname = win?.location?.hostname || ''
  writeLocaleCookie(valid, doc, hostname)
  writeStoredLocale(valid, storage)
  stripLangQueryParam(win)
  return valid
}
