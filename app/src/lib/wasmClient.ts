// Promise-based RPC client for the WASM Web Worker with automatic Canvas fallback for compression.
import WasmWorker from './worker.ts?worker'
import { canvasToBlob, getDeviceLimits, loadDrawable, makeCanvas } from './files'
import { t } from '../i18n'
import type {
  DocxDocumentPayload,
  ImageFormat,
  PdfTransformStep,
  WasmBytesResponse,
  WasmCompressOptions,
  WasmDocxToPdfOptions,
  WasmImagesToPdfOptions,
  WasmInspectPdfResponse,
  WasmProcessResponse,
  WasmWatermarkOptions,
} from '../types/localdoc'

interface WorkerSuccessMessage {
  id: number
  ok: true
  bytes?: Uint8Array
  meta?: unknown
  ms: number
}

interface WorkerErrorMessage {
  id: number
  ok: false
  error: string
}

type WorkerMessage = WorkerSuccessMessage | WorkerErrorMessage

interface PendingCall {
  resolve: (value: WorkerSuccessMessage) => void
  reject: (reason: Error) => void
  worker: Worker
}

const POOL_SIZE = Math.max(1, Math.min(getDeviceLimits().concurrency, (navigator.hardwareConcurrency || 2) - 1))
let pool: Worker[] = []
let nextId = 1
const pending = new Map<number, PendingCall>()
let rr = 0

function spawn(): Worker {
  const w = new WasmWorker()
  w.onmessage = (e: MessageEvent<WorkerMessage>) => {
    const m = e.data
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.ok) p.resolve(m)
    else p.reject(new Error(m.error))
  }
  w.onerror = (e: ErrorEvent) => {
    const msg = e?.message || t('common.workerStartError')
    for (const [id, p] of pending.entries()) {
      if (p.worker === w) {
        pending.delete(id)
        p.reject(new Error(msg))
      }
    }
    pool = pool.filter((x) => x !== w)
    try {
      w.terminate()
    } catch {}
  }
  return w
}

function call<TResult>(op: string, payload: unknown, transfer: Transferable[] = []): Promise<TResult> {
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') {
    return Promise.reject(new Error(t('common.wasmUnsupported')))
  }
  while (pool.length < POOL_SIZE) pool.push(spawn())
  const id = nextId++
  const w = pool[rr++ % pool.length]
  return new Promise<TResult>((resolve, reject) => {
    pending.set(id, {
      resolve: (v) => resolve(v as unknown as TResult),
      reject,
      worker: w,
    })
    w.postMessage({ id, op, payload }, transfer)
  })
}

const copy = (buf: ArrayBuffer): ArrayBuffer => buf.slice(0)

function isWasmFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '')
  const m = msg.toLowerCase()
  return /wasm|webassembly|worker|fetch|instantiate|compile|memory|tidak didukung|not supported/.test(m)
}

/** Browser Canvas + toBlob fallback if WASM cannot initialize on older browsers/devices. */
async function canvasCompressFallback(buffer: ArrayBuffer, opts: WasmCompressOptions = {}): Promise<WasmProcessResponse> {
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

    const render = async (rw: number, rh: number, format: ImageFormat, q: number): Promise<Blob> => {
      const c = makeCanvas(rw, rh)
      const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
      if (!ctx) throw new Error(t('common.canvasError'))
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

    const fmt: ImageFormat = (opts.format || 'jpeg').toLowerCase() === 'png' ? 'png' : 'jpeg'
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
  warmup: (): Promise<unknown> => call('warmup', {}).catch(() => {}),
  compress: async (buffer: ArrayBuffer, opts: WasmCompressOptions): Promise<WasmProcessResponse> => {
    const backup = copy(buffer)
    try {
      return await call<WasmProcessResponse>('compress', { buffer, opts }, [buffer])
    } catch (err) {
      if (!isWasmFailure(err)) throw err
      return canvasCompressFallback(backup, opts)
    }
  },
  watermark: (buffer: ArrayBuffer, wm: WasmWatermarkOptions, opts: WasmCompressOptions): Promise<WasmProcessResponse> =>
    call<WasmProcessResponse>('watermark', { buffer, wm, opts }, [buffer]),
  zip: (names: string[], buffers: ArrayBuffer[]): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('zip', { names, buffers }, buffers),
  imagesToPdf: (buffers: ArrayBuffer[], opts: WasmImagesToPdfOptions): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('imagesToPdf', { buffers, opts }, buffers),
  inspectPdf: (buffer: ArrayBuffer): Promise<WasmInspectPdfResponse> =>
    call<WasmInspectPdfResponse>('inspectPdf', { buffer: copy(buffer) }),
  mergePdfs: (buffers: ArrayBuffer[]): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('mergePdfs', { buffers }, buffers),
  transformPdf: (buffer: ArrayBuffer, plan: PdfTransformStep[]): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('transformPdf', { buffer: copy(buffer), plan }),
  buildDocx: (doc: DocxDocumentPayload, images: ArrayBuffer[] = []): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('buildDocx', { doc, images }, images),
  docxToPdf: (buffer: ArrayBuffer, opts: WasmDocxToPdfOptions): Promise<WasmBytesResponse> =>
    call<WasmBytesResponse>('docxToPdf', { buffer: copy(buffer), opts }),
  benchmarkPixels: (
    buffer: ArrayBuffer,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
  ): Promise<WasmBytesResponse> => call<WasmBytesResponse>('benchmarkPixels', { buffer, srcW, srcH, dstW, dstH }, [buffer]),
}
