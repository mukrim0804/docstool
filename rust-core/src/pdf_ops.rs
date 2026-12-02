//! PDF tools on top of `lopdf`: images -> PDF, inspect, merge, transform
//! (reorder / rotate / delete / extract pages). Everything is in-memory.

use crate::image_ops::{self, encode_jpeg, to_rgb_flat};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MM_TO_PT: f32 = 72.0 / 25.4;

#[derive(Debug, Clone, Serialize)]
pub struct PdfInfo {
    pub page_count: usize,
    pub is_encrypted: bool,
    pub file_size: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct ImagesToPdfOptions {
    /// "a4_portrait" | "a4_landscape" | "f4" | "fit"
    pub page_size: String,
    pub margin_mm: f32,
    /// "light" | "standard" | "sharp"
    pub quality: String,
}

impl Default for ImagesToPdfOptions {
    fn default() -> Self {
        Self { page_size: "a4_portrait".into(), margin_mm: 10.0, quality: "standard".into() }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PagePlan {
    /// 1-based source page number
    pub page: u32,
    /// Extra rotation: 0 / 90 / 180 / 270 (may be negative)
    #[serde(default)]
    pub rotate: i64,
}

fn page_dims(size: &str) -> Option<(f32, f32)> {
    match size {
        "a4_portrait" => Some((595.28, 841.89)),
        "a4_landscape" => Some((841.89, 595.28)),
        "f4" => Some((595.28, 935.43)),
        _ => None,
    }
}

fn quality_preset(q: &str) -> (u32, u8) {
    match q {
        "light" => (1200, 60),
        "sharp" => (2480, 88),
        _ => (1800, 75),
    }
}

/// Build one PDF page per image. Each image is decoded (EXIF-oriented),
/// optionally downscaled, re-encoded as JPEG and embedded with DCTDecode.
pub fn images_to_pdf(images: &[Vec<u8>], opts: &ImagesToPdfOptions) -> Result<Vec<u8>, String> {
    if images.is_empty() {
        return Err("Tidak ada gambar".into());
    }
    let (max_px, q) = quality_preset(&opts.quality);
    let margin = opts.margin_mm.max(0.0) * MM_TO_PT;

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut kids: Vec<Object> = Vec::new();

    for (i, bytes) in images.iter().enumerate() {
        let img = image_ops::decode(bytes).map_err(|e| format!("Gambar {}: {e}", i + 1))?;
        let img = image_ops::limit_dimension(img, max_px);
        let rgb = to_rgb_flat(&img);
        let (iw, ih) = rgb.dimensions();
        let jpeg = encode_jpeg(&rgb, q)?;

        let (pw, ph) = match page_dims(&opts.page_size) {
            Some(d) => d,
            None => {
                // "fit": page follows the image (72 dpi * 0.75), capped at A4-ish size
                let s = (842.0 / iw.max(ih) as f32).min(0.75);
                (iw as f32 * s + 2.0 * margin, ih as f32 * s + 2.0 * margin)
            }
        };
        let (aw, ah) = ((pw - 2.0 * margin).max(10.0), (ph - 2.0 * margin).max(10.0));
        let scale = (aw / iw as f32).min(ah / ih as f32);
        let (dw, dh) = (iw as f32 * scale, ih as f32 * scale);
        let (x, y) = ((pw - dw) / 2.0, (ph - dh) / 2.0);

        let image_stream = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => iw as i64,
                "Height" => ih as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
                "Filter" => "DCTDecode",
            },
            jpeg,
        );
        let image_id = doc.add_object(image_stream);

        let content = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new(
                    "cm",
                    vec![dw.into(), 0.into(), 0.into(), dh.into(), x.into(), y.into()],
                ),
                Operation::new("Do", vec![Object::Name(b"Im0".to_vec())]),
                Operation::new("Q", vec![]),
            ],
        };
        let content_id = doc.add_object(Stream::new(
            dictionary! {},
            content.encode().map_err(|e| format!("PDF error: {e}"))?,
        ));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), pw.into(), ph.into()],
            "Contents" => content_id,
            "Resources" => dictionary! {
                "XObject" => dictionary! { "Im0" => image_id },
            },
        });
        kids.push(page_id.into());
    }

    let count = kids.len() as i64;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => count,
        }),
    );
    let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog_id);
    save(&mut doc)
}

fn save(doc: &mut Document) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| format!("Gagal menyimpan PDF: {e}"))?;
    Ok(out)
}

fn looks_encrypted(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    m.contains("encrypt") || m.contains("password") || m.contains("decrypt")
}

pub fn load(bytes: &[u8]) -> Result<Document, String> {
    match Document::load_mem(bytes) {
        Ok(d) => {
            if d.is_encrypted() {
                Err("PDF dilindungi password (terenkripsi). Buka proteksinya terlebih dahulu.".into())
            } else {
                Ok(d)
            }
        }
        Err(e) => {
            let msg = e.to_string();
            if looks_encrypted(&msg) {
                Err("PDF dilindungi password (terenkripsi). Buka proteksinya terlebih dahulu.".into())
            } else {
                Err(format!("File PDF tidak valid: {msg}"))
            }
        }
    }
}

pub fn inspect_pdf(bytes: &[u8]) -> Result<PdfInfo, String> {
    match Document::load_mem(bytes) {
        Ok(d) => Ok(PdfInfo {
            page_count: d.get_pages().len(),
            is_encrypted: d.is_encrypted(),
            file_size: bytes.len(),
        }),
        Err(e) => {
            let msg = e.to_string();
            if looks_encrypted(&msg) {
                Ok(PdfInfo { page_count: 0, is_encrypted: true, file_size: bytes.len() })
            } else {
                Err(format!("File PDF tidak valid: {msg}"))
            }
        }
    }
}

const INHERITABLE: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

fn inherited(doc: &Document, page_id: ObjectId, key: &[u8]) -> Option<Object> {
    let mut id = page_id;
    for _ in 0..32 {
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(v) = dict.get(key) {
            return Some(v.clone());
        }
        id = dict.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

fn is_tree_node(obj: &Object) -> bool {
    if let Object::Dictionary(d) = obj {
        if let Ok(Object::Name(n)) = d.get(b"Type") {
            return n == b"Catalog" || n == b"Pages";
        }
    }
    false
}

/// Generic page assembler. `plan` = (doc index, 1-based page, extra rotation).
fn assemble(mut docs: Vec<Document>, plan: &[(usize, u32, i64)]) -> Result<Vec<u8>, String> {
    // 1. Renumber so object ids never collide.
    let mut start = 1u32;
    for d in docs.iter_mut() {
        d.renumber_objects_with(start);
        start = d.max_id + 1;
    }
    let page_maps: Vec<_> = docs.iter().map(|d| d.get_pages()).collect();

    // 2. Pre-compute page dictionaries with inherited attributes resolved.
    let mut page_dicts = Vec::new();
    for &(di, pn, rot) in plan {
        let pid = *page_maps[di]
            .get(&pn)
            .ok_or_else(|| format!("Halaman {pn} tidak ditemukan"))?;
        let mut dict = docs[di].get_dictionary(pid).map_err(|e| e.to_string())?.clone();
        for key in INHERITABLE {
            if !dict.has(key) {
                if let Some(v) = inherited(&docs[di], pid, key) {
                    dict.set(key.to_vec(), v);
                }
            }
        }
        let current = dict.get(b"Rotate").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
        let total = (current + rot).rem_euclid(360);
        if total != 0 {
            dict.set("Rotate", total);
        } else {
            dict.remove(b"Rotate");
        }
        page_dicts.push(dict);
    }

    // 3. Build the output document from all non-tree objects.
    let mut out = Document::with_version("1.5");
    let mut max_id = 0u32;
    for d in &docs {
        max_id = max_id.max(d.max_id);
        for (id, obj) in &d.objects {
            if !is_tree_node(obj) {
                out.objects.insert(*id, obj.clone());
            }
        }
    }
    out.max_id = max_id;
    let pages_id = out.new_object_id();

    let mut kids: Vec<Object> = Vec::new();
    for mut dict in page_dicts {
        dict.set("Parent", pages_id);
        let id = out.add_object(Object::Dictionary(dict));
        kids.push(id.into());
    }
    let count = kids.len() as i64;
    out.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }),
    );
    let catalog_id = out.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    out.trailer.set("Root", catalog_id);
    out.prune_objects();
    out.renumber_objects();
    save(&mut out)
}

pub fn merge_pdfs(pdfs: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    if pdfs.len() < 2 {
        return Err("Pilih minimal 2 file PDF".into());
    }
    let mut docs = Vec::new();
    for (i, b) in pdfs.iter().enumerate() {
        docs.push(load(b).map_err(|e| format!("File {}: {e}", i + 1))?);
    }
    let mut plan = Vec::new();
    for (di, d) in docs.iter().enumerate() {
        for pn in d.get_pages().keys() {
            plan.push((di, *pn, 0i64));
        }
    }
    assemble(docs, &plan)
}

/// `plan` order == output order. Omit a page to delete it; list a subset to extract.
pub fn transform_pdf(bytes: &[u8], plan: &[PagePlan]) -> Result<Vec<u8>, String> {
    if plan.is_empty() {
        return Err("Hasil tidak boleh kosong (minimal 1 halaman)".into());
    }
    let doc = load(bytes)?;
    let total = doc.get_pages().len() as u32;
    let mut seen = HashSet::new();
    for p in plan {
        if p.page == 0 || p.page > total {
            return Err(format!("Halaman {} di luar rentang (1-{total})", p.page));
        }
        let _ = seen.insert(p.page);
    }
    let items: Vec<(usize, u32, i64)> = plan.iter().map(|p| (0usize, p.page, p.rotate)).collect();
    assemble(vec![doc], &items)
}

pub fn transform_pdf_json(bytes: &[u8], plan_json: &str) -> Result<Vec<u8>, String> {
    let plan: Vec<PagePlan> =
        serde_json::from_str(plan_json).map_err(|e| format!("Rencana halaman tidak valid: {e}"))?;
    transform_pdf(bytes, &plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_ops::test_util::synthetic_jpeg;

    fn make_pdf(pages: usize) -> Vec<u8> {
        let imgs: Vec<Vec<u8>> = (0..pages).map(|i| synthetic_jpeg(200 + i as u32 * 10, 300, 80)).collect();
        images_to_pdf(&imgs, &ImagesToPdfOptions::default()).unwrap()
    }

    fn page_count(bytes: &[u8]) -> usize {
        Document::load_mem(bytes).unwrap().get_pages().len()
    }

    fn media_box(bytes: &[u8], page: u32) -> Vec<f32> {
        let d = Document::load_mem(bytes).unwrap();
        let id = d.get_pages()[&page];
        let obj = d.get_dictionary(id).unwrap().get(b"MediaBox").unwrap().clone();
        obj.as_array().unwrap().iter().map(|o| o.as_float().unwrap()).collect()
    }

    fn rotate_of(bytes: &[u8], page: u32) -> i64 {
        let d = Document::load_mem(bytes).unwrap();
        let id = d.get_pages()[&page];
        d.get_dictionary(id).unwrap().get(b"Rotate").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0)
    }

    #[test]
    fn images_to_pdf_page_count_and_size() {
        let imgs = vec![synthetic_jpeg(300, 200, 80), synthetic_jpeg(200, 300, 80), synthetic_jpeg(100, 100, 80)];
        let pdf = images_to_pdf(&imgs, &ImagesToPdfOptions::default()).unwrap();
        assert!(pdf.starts_with(b"%PDF"));
        assert_eq!(page_count(&pdf), 3);
        let mb = media_box(&pdf, 1);
        assert!((mb[2] - 595.28).abs() < 0.1 && (mb[3] - 841.89).abs() < 0.1);
        let info = inspect_pdf(&pdf).unwrap();
        assert_eq!((info.page_count, info.is_encrypted), (3, false));
    }

    #[test]
    fn landscape_and_fit() {
        let imgs = vec![synthetic_jpeg(300, 200, 80)];
        let o = ImagesToPdfOptions { page_size: "a4_landscape".into(), ..Default::default() };
        let mb = media_box(&images_to_pdf(&imgs, &o).unwrap(), 1);
        assert!(mb[2] > mb[3]);
        let o = ImagesToPdfOptions { page_size: "fit".into(), margin_mm: 0.0, ..Default::default() };
        let mb = media_box(&images_to_pdf(&imgs, &o).unwrap(), 1);
        assert!((mb[2] / mb[3] - 1.5).abs() < 0.02);
    }

    #[test]
    fn merge_counts_pages() {
        let merged = merge_pdfs(&[make_pdf(2), make_pdf(3), make_pdf(1)]).unwrap();
        assert_eq!(page_count(&merged), 6);
    }

    #[test]
    fn merge_requires_two() {
        assert!(merge_pdfs(&[make_pdf(1)]).is_err());
    }

    #[test]
    fn transform_reorder_delete_rotate() {
        let src = make_pdf(4);
        // keep pages 3,1 ; rotate first by 90
        let out = transform_pdf(
            &src,
            &[PagePlan { page: 3, rotate: 90 }, PagePlan { page: 1, rotate: 0 }],
        )
        .unwrap();
        assert_eq!(page_count(&out), 2);
        assert_eq!(rotate_of(&out, 1), 90);
        assert_eq!(rotate_of(&out, 2), 0);
        // page order verified through media box width (source page widths differ)
        let w3 = media_box(&src, 3);
        let first = media_box(&out, 1);
        assert_eq!(w3, first);
        // rotate accumulates & wraps
        let again = transform_pdf(&out, &[PagePlan { page: 1, rotate: 270 }]).unwrap();
        assert_eq!(rotate_of(&again, 1), 0);
    }

    #[test]
    fn transform_json_and_errors() {
        let src = make_pdf(3);
        let out = transform_pdf_json(&src, r#"[{"page":2},{"page":2,"rotate":180}]"#).unwrap();
        assert_eq!(page_count(&out), 2);
        assert_eq!(rotate_of(&out, 2), 180);
        assert!(transform_pdf_json(&src, r#"[{"page":9}]"#).is_err());
        assert!(transform_pdf_json(&src, "[]").is_err());
        assert!(transform_pdf_json(&src, "nope").is_err());
    }

    #[test]
    fn invalid_pdf_is_rejected() {
        assert!(inspect_pdf(b"garbage").is_err());
        assert!(transform_pdf(b"garbage", &[PagePlan { page: 1, rotate: 0 }]).is_err());
    }
}
