import { t } from '../i18n'

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '-'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export const baseName = (name) => name.replace(/\.[^.]+$/, '')

export const saved = (a, b) => (a > 0 ? Math.max(0, Math.round((1 - b / a) * 100)) : 0)

export function sizeDelta(orig, out) {
  if (!orig || orig <= 0) return { smaller: true, pct: 0 }
  if (out <= orig) return { smaller: true, pct: Math.round((1 - out / orig) * 100) }
  return { smaller: false, pct: Math.round(((out - orig) / orig) * 100) }
}

export function todayId() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`
}

export function download(blobOrBytes, name, type = 'application/octet-stream') {
  const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export const extFor = (format) => (format === 'png' ? 'png' : 'jpg')
export const mimeFor = (format) => (format === 'png' ? 'image/png' : 'image/jpeg')

export const isImage = (f) => /^image\/(jpeg|png|webp)$/.test(f.type || '') || /\.(jpe?g|png|webp)$/i.test(f.name || '')
export const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')
export const isDocx = (f) =>
  f.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(f.name || '')

/** Lower batch/size limits on mobile or low-RAM devices to keep browser tabs stable. */
export function getDeviceLimits() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''
  const lowMem = typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4
  const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (coarse && lowMem)
  return isMobile
    ? { isMobile: true, maxFiles: 20, maxMb: 15, concurrency: 1 }
    : { isMobile: false, maxFiles: 50, maxMb: 25, concurrency: 2 }
}

/** Create a canvas that works on Safari < 16.4 as well as modern browsers. */
export function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h)
    if (typeof c.convertToBlob === 'function') return c
  }
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type, quality })
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('common.canvasError')))), type, quality)
  })
}

/** Decode any Blob/File into an ImageBitmap or HTMLImageElement (Safari-safe). */
export async function loadDrawable(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' })
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }
    } catch {
      const bmp = await createImageBitmap(blob)
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }
    }
  }
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise((res, rej) => {
      const el = new Image()
      el.onload = () => res(el)
      el.onerror = () => rej(new Error(t('common.imageReadError')))
      el.src = url
    })
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) }
  } catch (e) {
    URL.revokeObjectURL(url)
    throw e
  }
}

/** Decode WebP (or unknown image MIME) through browser Canvas so the Rust JPEG/PNG core can process it. */
export async function toJpegIfNeeded(file, preferPng = false) {
  const type = file.type || ''
  const name = file.name || ''
  if (/^image\/(jpeg|png)$/i.test(type) || /\.(jpe?g|png)$/i.test(name)) return file.arrayBuffer()
  const d = await loadDrawable(file)
  try {
    const c = makeCanvas(d.width, d.height)
    const ctx = c.getContext('2d')
    if (!preferPng) {
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, d.width, d.height)
    }
    ctx.drawImage(d.source, 0, 0)
    const blob = await canvasToBlob(c, preferPng ? 'image/png' : 'image/jpeg', 0.95)
    return blob.arrayBuffer()
  } finally {
    d.close()
  }
}

export async function rotateImageBlob(blob, deg = 90) {
  const d = await loadDrawable(blob)
  try {
    const swap = deg % 180 !== 0
    const c = makeCanvas(swap ? d.height : d.width, swap ? d.width : d.height)
    const ctx = c.getContext('2d')
    ctx.translate(c.width / 2, c.height / 2)
    ctx.rotate((deg * Math.PI) / 180)
    ctx.drawImage(d.source, -d.width / 2, -d.height / 2)
    return await canvasToBlob(c, 'image/jpeg', 0.95)
  } finally {
    d.close()
  }
}

/** Parse "1-3, 5, 8-10" into a sorted unique list of valid page numbers. */
export function parseRanges(text, max) {
  const out = new Set()
  for (const part of text.split(',')) {
    const t = part.trim()
    if (!t) continue
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/)
    if (m) {
      let [a, b] = [+m[1], +m[2]]
      if (a > b) [a, b] = [b, a]
      for (let i = a; i <= b; i++) if (i >= 1 && i <= max) out.add(i)
    } else if (/^\d+$/.test(t)) {
      const n = +t
      if (n >= 1 && n <= max) out.add(n)
    } else return null
  }
  return [...out].sort((a, b) => a - b)
}
