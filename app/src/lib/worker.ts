// Web Worker: hosts the Rust WASM core so the UI thread never blocks.
// Note: init() is invoked inside onmessage so wasm-bindgen's built-in cache can retry if an initial load fails.
import init, {
  compressImage,
  applyWatermark,
  createZip,
  imagesToPdf,
  inspectPdf,
  mergePdfs,
  transformPdf,
  buildDocx,
  docxToPdf,
  benchmarkPixelPipeline,
  type ProcessResult as WasmProcessResult,
} from '../wasm/localdoc_core.js'
import type {
  DocxDocumentPayload,
  PdfInspectMeta,
  PdfTransformStep,
  WasmCompressOptions,
  WasmDocxToPdfOptions,
  WasmImagesToPdfOptions,
  WasmProcessMeta,
  WasmWatermarkOptions,
} from '../types/localdoc'

interface WorkerOpPayloads {
  warmup: Record<string, never>
  compress: { buffer: ArrayBuffer; opts: WasmCompressOptions }
  watermark: { buffer: ArrayBuffer; wm: WasmWatermarkOptions; opts: WasmCompressOptions }
  zip: { names: string[]; buffers: ArrayBuffer[] }
  imagesToPdf: { buffers: ArrayBuffer[]; opts: WasmImagesToPdfOptions }
  inspectPdf: { buffer: ArrayBuffer }
  mergePdfs: { buffers: ArrayBuffer[] }
  transformPdf: { buffer: ArrayBuffer; plan: PdfTransformStep[] }
  buildDocx: { doc: DocxDocumentPayload; images?: ArrayBuffer[] }
  docxToPdf: { buffer: ArrayBuffer; opts: WasmDocxToPdfOptions }
  benchmarkPixels: { buffer: ArrayBuffer; srcW: number; srcH: number; dstW: number; dstH: number }
}

type WorkerOp = keyof WorkerOpPayloads

interface WorkerRequest<K extends WorkerOp = WorkerOp> {
  id: number
  op: K
  payload: WorkerOpPayloads[K]
}

interface OpResult {
  bytes?: Uint8Array
  meta?: WasmProcessMeta | PdfInspectMeta | { ready: boolean }
}

interface WorkerScopeLike {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void | Promise<void>) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

const workerSelf = globalThis as unknown as WorkerScopeLike

function pack(r: WasmProcessResult): { bytes: Uint8Array; meta: WasmProcessMeta } {
  const bytes = r.bytes
  const meta: WasmProcessMeta = {
    width: r.width,
    height: r.height,
    format: r.format,
    finalQuality: r.finalQuality,
    originalBytes: r.originalBytes,
    outputBytes: r.outputBytes,
    targetMet: r.targetMet,
    engine: 'rust_wasm',
  }
  r.free()
  return { bytes, meta }
}

const ops: { [K in WorkerOp]: (payload: WorkerOpPayloads[K]) => OpResult } = {
  warmup: () => ({ meta: { ready: true } }),
  compress: ({ buffer, opts }) => pack(compressImage(new Uint8Array(buffer), opts)),
  watermark: ({ buffer, wm, opts }) => pack(applyWatermark(new Uint8Array(buffer), wm, opts)),
  zip: ({ names, buffers }) => ({
    bytes: createZip(
      names,
      buffers.map((b) => new Uint8Array(b)),
    ),
  }),
  imagesToPdf: ({ buffers, opts }) => ({
    bytes: imagesToPdf(
      buffers.map((b) => new Uint8Array(b)),
      opts,
    ),
  }),
  inspectPdf: ({ buffer }) => ({ meta: inspectPdf(new Uint8Array(buffer)) as PdfInspectMeta }),
  mergePdfs: ({ buffers }) => ({ bytes: mergePdfs(buffers.map((b) => new Uint8Array(b))) }),
  transformPdf: ({ buffer, plan }) => ({ bytes: transformPdf(new Uint8Array(buffer), JSON.stringify(plan)) }),
  buildDocx: ({ doc, images }) => ({
    bytes: buildDocx(
      JSON.stringify(doc),
      (images || []).map((b) => new Uint8Array(b)),
    ),
  }),
  docxToPdf: ({ buffer, opts }) => ({ bytes: docxToPdf(new Uint8Array(buffer), opts) }),
  benchmarkPixels: ({ buffer, srcW, srcH, dstW, dstH }) => ({
    bytes: benchmarkPixelPipeline(new Uint8Array(buffer), srcW, srcH, dstW, dstH),
  }),
}

workerSelf.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const { id, op, payload } = e.data
  try {
    await init()
    const t0 = performance.now()
    const handler = ops[op] as (p: WorkerOpPayloads[WorkerOp]) => OpResult
    const out = handler(payload)
    const ms = Math.round((performance.now() - t0) * 10) / 10
    const transfer: Transferable[] = out.bytes ? [out.bytes.buffer] : []
    workerSelf.postMessage({ id, ok: true, bytes: out.bytes, meta: out.meta, ms }, transfer)
  } catch (err: unknown) {
    const message = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err)
    workerSelf.postMessage({ id, ok: false, error: message })
  }
}
