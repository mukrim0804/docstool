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
} from '../wasm/localdoc_core.js'

function pack(r) {
  const bytes = r.bytes
  const meta = {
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

const ops = {
  warmup: () => ({ meta: { ready: true } }),
  compress: ({ buffer, opts }) => pack(compressImage(new Uint8Array(buffer), opts)),
  watermark: ({ buffer, wm, opts }) => pack(applyWatermark(new Uint8Array(buffer), wm, opts)),
  zip: ({ names, buffers }) => ({ bytes: createZip(names, buffers.map((b) => new Uint8Array(b))) }),
  imagesToPdf: ({ buffers, opts }) => ({ bytes: imagesToPdf(buffers.map((b) => new Uint8Array(b)), opts) }),
  inspectPdf: ({ buffer }) => ({ meta: inspectPdf(new Uint8Array(buffer)) }),
  mergePdfs: ({ buffers }) => ({ bytes: mergePdfs(buffers.map((b) => new Uint8Array(b))) }),
  transformPdf: ({ buffer, plan }) => ({ bytes: transformPdf(new Uint8Array(buffer), JSON.stringify(plan)) }),
  buildDocx: ({ doc, images }) => ({ bytes: buildDocx(JSON.stringify(doc), (images || []).map((b) => new Uint8Array(b))) }),
  docxToPdf: ({ buffer, opts }) => ({ bytes: docxToPdf(new Uint8Array(buffer), opts) }),
  benchmarkPixels: ({ buffer, srcW, srcH, dstW, dstH }) => ({
    bytes: benchmarkPixelPipeline(new Uint8Array(buffer), srcW, srcH, dstW, dstH),
  }),
}

self.onmessage = async (e) => {
  const { id, op, payload } = e.data
  try {
    await init()
    const t0 = performance.now()
    const out = ops[op](payload)
    const ms = Math.round((performance.now() - t0) * 10) / 10
    const transfer = out.bytes ? [out.bytes.buffer] : []
    self.postMessage({ id, ok: true, bytes: out.bytes, meta: out.meta, ms }, transfer)
  } catch (err) {
    self.postMessage({ id, ok: false, error: typeof err === 'string' ? err : err?.message || String(err) })
  }
}
