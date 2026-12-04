// Promise-based RPC client for the WASM Web Worker with automatic Canvas fallback for compression.
import WasmWorker from './worker.js?worker'
import { canvasToBlob, getDeviceLimits, loadDrawable, makeCanvas } from './files'
import { t } from '../i18n'

const POOL_SIZE = Math.max(1, Math.min(getDeviceLimits().concurrency, (navigator.hardwareConcurrency || 2) - 1))
let pool = []
let nextId = 1
const pending = new Map()
let rr = 0

function spawn() {
  const w = new WasmWorker()
  w.onmessage = (e) => {
    const m = e.data
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    m.ok ? p.resolve(m) : p.reject(new Error(m.error))
  }
  w.onerror = (e) => {
    const msg = e?.message || t('common.workerStartError')
    for (const [id, p] of pending.entries()) {
      if (p.worker === w) {
        pending.delete(id)
        p.reject(new Error(msg))
      }
    }
    pool = pool.filter((x) => x !== w)
    try { w.terminate() } catch {}
  }
  return w
}

function call(op, payload, transfer = []) {
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') {
    return Promise.reject(new Error(t('common.wasmUnsupported')))
  }
  while (pool.length < POOL_SIZE) pool.push(spawn())
  const id = nextId++
  const w = pool[rr++ % pool.length]
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, worker: w })
    w.postMessage({ id, op, payload }, transfer)
  })
}

const copy = (buf) => buf.slice(0)

function isWasmFailure(err) {
  const m = String(err?.message || err || '').toLowerCase()
  return /wasm|webassembly|worker|fetch|instantiate|compile|memory|tidak didukung|not supported/.test(m)
}

/** Browser Canvas + toBlob fallback if WASM cannot initialize on older browsers/devices. */
async function canvasCompressFallback(buffer, opts = {}) {
  const t0 = performance.now()
  const originalBytes = buffer.byteLength
  const srcBlob = new Blob([buffer])
  const d = await loadDrawable(srcBlob)
  try {
    let w = d.width
    let h = d.height
    const maxDim = opts.max_dim || 0
    if (maxDim > 0 && Math.max(w, h) > maxDim) {
      const s = maxDim / Math.max(w, h)
      w = Math.max(16, Math.round(w * s))
      h = Math.max(16, Math.round(h * s))
    }

    const render = async (rw, rh, format, q) => {
      const c = makeCanvas(rw, rh)
      const ctx = c.getContext('2d')
      if (format !== 'png') {
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, rw, rh)
      }
      ctx.drawImage(d.source, 0, 0, rw, rh)
      const mime = format === 'png' ? 'image/png' : 'image/jpeg'
      return canvasToBlob(c, mime, q / 100)
    }

    const target = (opts.target_kb || 0) * 1024
    if (target > 0) {
      let curW = w
      let curH = h
      for (let round = 0; round < 14; round++) {
        const smallest = await render(curW, curH, 'jpeg', 15)
        if (smallest.size <= target || Math.max(curW, curH) <= 64) {
          let lo = 15
          let hi = 95
          let bestQ = 15
          let bestBlob = smallest
          if (smallest.size <= target) {
            for (let i = 0; i < 7 && lo < hi; i++) {
              const mid = Math.ceil((lo + hi) / 2)
              const cand = await render(curW, curH, 'jpeg', mid)
              if (cand.size <= target) {
                bestQ = mid
                bestBlob = cand
                lo = mid
              } else {
                hi = mid - 1
              }
            }
          }
          const bytes = new Uint8Array(await bestBlob.arrayBuffer())
          const ms = Math.round((performance.now() - t0) * 10) / 10
          return {
            bytes,
            ms,
            meta: {
              width: curW,
              height: curH,
              format: 'jpeg',
              finalQuality: bestQ,
              originalBytes,
              outputBytes: bytes.length,
              targetMet: bytes.length <= target,
              engine: 'canvas_fallback',
            },
          }
        }
        curW = Math.max(16, Math.round(curW * 0.85))
        curH = Math.max(16, Math.round(curH * 0.85))
      }
    }

    const fmt = (opts.format || 'jpeg').toLowerCase() === 'png' ? 'png' : 'jpeg'
    const q = Math.min(95, Math.max(10, opts.quality || 80))
    const blob = await render(w, h, fmt, q)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const ms = Math.round((performance.now() - t0) * 10) / 10
    return {
      bytes,
      ms,
      meta: {
        width: w,
        height: h,
        format: fmt,
        finalQuality: fmt === 'png' ? 100 : q,
        originalBytes,
        outputBytes: bytes.length,
        targetMet: true,
        engine: 'canvas_fallback',
      },
    }
  } finally {
    d.close()
  }
}

export const wasm = {
  warmup: () => call('warmup', {}).catch(() => {}),
  /** @returns {Promise<{bytes:Uint8Array, meta:object, ms:number}>} */
  compress: async (buffer, opts) => {
    const backup = copy(buffer)
    try {
      return await call('compress', { buffer, opts }, [buffer])
    } catch (err) {
      if (!isWasmFailure(err)) throw err
      return canvasCompressFallback(backup, opts)
    }
  },
  watermark: (buffer, wm, opts) => call('watermark', { buffer, wm, opts }, [buffer]),
  zip: (names, buffers) => call('zip', { names, buffers }, buffers),
  imagesToPdf: (buffers, opts) => call('imagesToPdf', { buffers, opts }, buffers),
  inspectPdf: (buffer) => call('inspectPdf', { buffer: copy(buffer) }),
  mergePdfs: (buffers) => call('mergePdfs', { buffers }, buffers),
  transformPdf: (buffer, plan) => call('transformPdf', { buffer: copy(buffer), plan }),
  buildDocx: (doc, images = []) => call('buildDocx', { doc, images }, images),
  docxToPdf: (buffer, opts) => call('docxToPdf', { buffer: copy(buffer), opts }),
  benchmarkPixels: (buffer, srcW, srcH, dstW, dstH) =>
    call('benchmarkPixels', { buffer, srcW, srcH, dstW, dstH }, [buffer]),
}
