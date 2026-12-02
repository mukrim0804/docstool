//! LocalDoc core: Rust -> WebAssembly API (100% client-side, zero upload).
//!
//! Timing (`duration_ms`) is measured by the JS Web Worker because
//! `std::time::Instant` is unavailable on wasm32-unknown-unknown.

pub mod docx_ops;
pub mod image_ops;
pub mod pdf_ops;
pub mod watermark;
pub mod zip_ops;

use image_ops::{CompressOptions, CompressOutput};
use js_sys::{Array, Uint8Array};
use wasm_bindgen::prelude::*;

fn err(e: String) -> JsError {
    JsError::new(&e)
}

fn opts<T: serde::de::DeserializeOwned + Default>(v: JsValue) -> Result<T, JsError> {
    if v.is_undefined() || v.is_null() {
        return Ok(T::default());
    }
    serde_wasm_bindgen::from_value(v).map_err(|e| JsError::new(&format!("Opsi tidak valid: {e}")))
}

/// Result of image compression / watermarking.
#[wasm_bindgen]
pub struct ProcessResult {
    inner: CompressOutput,
}

#[wasm_bindgen]
impl ProcessResult {
    #[wasm_bindgen(getter)]
    pub fn bytes(&self) -> Uint8Array {
        Uint8Array::from(self.inner.bytes.as_slice())
    }
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.inner.width
    }
    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.inner.height
    }
    #[wasm_bindgen(getter)]
    pub fn format(&self) -> String {
        self.inner.format.clone()
    }
    #[wasm_bindgen(getter, js_name = finalQuality)]
    pub fn final_quality(&self) -> u8 {
        self.inner.final_quality
    }
    #[wasm_bindgen(getter, js_name = originalBytes)]
    pub fn original_bytes(&self) -> usize {
        self.inner.original_bytes
    }
    #[wasm_bindgen(getter, js_name = outputBytes)]
    pub fn output_bytes(&self) -> usize {
        self.inner.output_bytes
    }
    #[wasm_bindgen(getter, js_name = targetMet)]
    pub fn target_met(&self) -> bool {
        self.inner.target_met
    }
}

/// opts: { format: "jpeg"|"png", quality: 10..95, max_dim: px, target_kb: KB }
#[wasm_bindgen(js_name = compressImage)]
pub fn compress_image(bytes: &[u8], options: JsValue) -> Result<ProcessResult, JsError> {
    let o: CompressOptions = opts(options)?;
    image_ops::compress_bytes(bytes, &o).map(|inner| ProcessResult { inner }).map_err(err)
}

/// wm: { text, pattern, angle_deg, opacity, font_size, color_hex, spacing }
/// compress: same shape as compressImage options
#[wasm_bindgen(js_name = applyWatermark)]
pub fn apply_watermark(bytes: &[u8], wm: JsValue, compress: JsValue) -> Result<ProcessResult, JsError> {
    let w: watermark::WatermarkOptions = opts(wm)?;
    let c: CompressOptions = opts(compress)?;
    watermark::watermark_bytes(bytes, &w, &c).map(|inner| ProcessResult { inner }).map_err(err)
}

fn to_vecs(arr: &Array) -> Vec<Vec<u8>> {
    arr.iter().map(|v| Uint8Array::new(&v).to_vec()).collect()
}

/// names: string[], files: Uint8Array[] -> Uint8Array (.zip)
#[wasm_bindgen(js_name = createZip)]
pub fn create_zip(names: Array, files: Array) -> Result<Uint8Array, JsError> {
    let names: Vec<String> = names.iter().map(|v| v.as_string().unwrap_or_default()).collect();
    let files = to_vecs(&files);
    if names.len() != files.len() {
        return Err(JsError::new("Jumlah nama dan file tidak sama"));
    }
    let entries: Vec<(String, Vec<u8>)> = names.into_iter().zip(files).collect();
    zip_ops::build_zip(&entries).map(|b| Uint8Array::from(b.as_slice())).map_err(err)
}

/// opts: { page_size: "a4_portrait"|"a4_landscape"|"f4"|"fit", margin_mm, quality: "light"|"standard"|"sharp" }
#[wasm_bindgen(js_name = imagesToPdf)]
pub fn images_to_pdf(images: Array, options: JsValue) -> Result<Uint8Array, JsError> {
    let o: pdf_ops::ImagesToPdfOptions = opts(options)?;
    pdf_ops::images_to_pdf(&to_vecs(&images), &o)
        .map(|b| Uint8Array::from(b.as_slice()))
        .map_err(err)
}

/// -> { page_count, is_encrypted, file_size }
#[wasm_bindgen(js_name = inspectPdf)]
pub fn inspect_pdf(bytes: &[u8]) -> Result<JsValue, JsError> {
    let info = pdf_ops::inspect_pdf(bytes).map_err(err)?;
    serde_wasm_bindgen::to_value(&info).map_err(|e| JsError::new(&e.to_string()))
}

#[wasm_bindgen(js_name = mergePdfs)]
pub fn merge_pdfs(pdfs: Array) -> Result<Uint8Array, JsError> {
    pdf_ops::merge_pdfs(&to_vecs(&pdfs)).map(|b| Uint8Array::from(b.as_slice())).map_err(err)
}

/// plan_json: [{"page":3,"rotate":90},{"page":1}]  (order = output order)
#[wasm_bindgen(js_name = transformPdf)]
pub fn transform_pdf(bytes: &[u8], plan_json: &str) -> Result<Uint8Array, JsError> {
    pdf_ops::transform_pdf_json(bytes, plan_json)
        .map(|b| Uint8Array::from(b.as_slice()))
        .map_err(err)
}

/// doc_json: { pages: [{ paragraphs: [{ text, heading, bold }], image_index?, image_width?, image_height? }] }
/// images: Uint8Array[] (optional scanned-page JPEGs referenced by image_index)
#[wasm_bindgen(js_name = buildDocx)]
pub fn build_docx(doc_json: &str, images: Array) -> Result<Uint8Array, JsError> {
    let input: docx_ops::DocxInput =
        serde_json::from_str(doc_json).map_err(|e| JsError::new(&format!("Data dokumen tidak valid: {e}")))?;
    docx_ops::build_docx(&input, &to_vecs(&images))
        .map(|b| Uint8Array::from(b.as_slice()))
        .map_err(err)
}

/// opts: { page_size: "a4_portrait"|"a4_landscape"|"f4", margin_mm }
#[wasm_bindgen(js_name = docxToPdf)]
pub fn docx_to_pdf(bytes: &[u8], options: JsValue) -> Result<Uint8Array, JsError> {
    let o: docx_ops::DocxToPdfOptions = opts(options)?;
    docx_ops::docx_to_pdf(bytes, &o)
        .map(|b| Uint8Array::from(b.as_slice()))
        .map_err(err)
}

/// Apples-to-apples pixel processing benchmark kernel (bilinear resize + 3x3 sharpen + watermark blend).
#[wasm_bindgen(js_name = benchmarkPixelPipeline)]
pub fn benchmark_pixel_pipeline(rgba: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Result<Uint8Array, JsError> {
    image_ops::benchmark_pixel_pipeline(rgba, src_w, src_h, dst_w, dst_h)
        .map(|b| Uint8Array::from(b.as_slice()))
        .map_err(err)
}
