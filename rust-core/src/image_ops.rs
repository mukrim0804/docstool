//! Image decoding, EXIF-aware orientation, resize, JPEG/PNG encoding and
//! "target size" compression (binary search on JPEG quality + downscale).
//!
//! Everything is pure Rust so it can be unit tested on the host.
//! EXIF/GPS metadata is always stripped because we re-encode from pixels.

use image::{imageops::FilterType, DynamicImage, ExtendedColorType, ImageEncoder, RgbImage};
use serde::{Deserialize, Serialize};

pub const MIN_QUALITY: u8 = 15;
pub const MAX_QUALITY: u8 = 95;

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct CompressOptions {
    /// "jpeg" | "png"  (WebP encoding is not supported in the pure-Rust build)
    pub format: String,
    /// 10..=95, used when `target_kb` is 0
    pub quality: u8,
    /// Longest side limit in px, 0 = keep original
    pub max_dim: u32,
    /// Target output size in KB, 0 = disabled. Forces JPEG output.
    pub target_kb: u32,
}

impl Default for CompressOptions {
    fn default() -> Self {
        Self {
            format: "jpeg".into(),
            quality: 80,
            max_dim: 0,
            target_kb: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CompressOutput {
    #[serde(skip)]
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub final_quality: u8,
    pub original_bytes: usize,
    pub output_bytes: usize,
    /// false when a target was requested but could not be reached
    pub target_met: bool,
}

/// Parse the EXIF orientation (1..=8) of a JPEG. Returns 1 when unknown.
pub fn jpeg_exif_orientation(data: &[u8]) -> u8 {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return 1;
    }
    let mut i = 2usize;
    while i + 4 <= data.len() {
        if data[i] != 0xFF {
            return 1;
        }
        let marker = data[i + 1];
        if marker == 0xD8 || (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            i += 2;
            continue;
        }
        if marker == 0xDA || marker == 0xD9 {
            return 1;
        }
        let len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        if len < 2 || i + 2 + len > data.len() {
            return 1;
        }
        if marker == 0xE1 {
            let seg = &data[i + 4..i + 2 + len];
            if seg.len() > 14 && &seg[..6] == b"Exif\0\0" {
                return parse_tiff_orientation(&seg[6..]).unwrap_or(1);
            }
        }
        i += 2 + len;
    }
    1
}

fn parse_tiff_orientation(t: &[u8]) -> Option<u8> {
    if t.len() < 8 {
        return None;
    }
    let le = match &t[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let rd16 = |o: usize| -> Option<u16> {
        let b = t.get(o..o + 2)?;
        Some(if le { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) })
    };
    let rd32 = |o: usize| -> Option<u32> {
        let b = t.get(o..o + 4)?;
        Some(if le {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    };
    let ifd = rd32(4)? as usize;
    let n = rd16(ifd)? as usize;
    for k in 0..n {
        let e = ifd + 2 + k * 12;
        if rd16(e)? == 0x0112 {
            let v = rd16(e + 8)?;
            return if (1..=8).contains(&v) { Some(v as u8) } else { None };
        }
    }
    None
}

pub fn apply_orientation(img: DynamicImage, o: u8) -> DynamicImage {
    match o {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// Decode any supported image (JPEG/PNG) and apply EXIF orientation.
pub fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    let img = image::load_from_memory(bytes).map_err(|e| format!("Gambar tidak valid: {e}"))?;
    Ok(apply_orientation(img, jpeg_exif_orientation(bytes)))
}

/// Flatten to RGB, compositing transparency on white.
pub fn to_rgb_flat(img: &DynamicImage) -> RgbImage {
    if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        let mut out = RgbImage::new(w, h);
        for (x, y, p) in rgba.enumerate_pixels() {
            let a = p[3] as u32;
            let m = |c: u8| ((c as u32 * a + 255 * (255 - a)) / 255) as u8;
            out.put_pixel(x, y, image::Rgb([m(p[0]), m(p[1]), m(p[2])]));
        }
        out
    } else {
        img.to_rgb8()
    }
}

pub fn encode_jpeg(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality.clamp(1, 100))
        .encode(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
        .map_err(|e| format!("Gagal encode JPEG: {e}"))?;
    Ok(buf)
}

pub fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let rgba = img.to_rgba8();
    let mut buf = Vec::new();
    image::codecs::png::PngEncoder::new(&mut buf)
        .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
        .map_err(|e| format!("Gagal encode PNG: {e}"))?;
    Ok(buf)
}

pub fn limit_dimension(img: DynamicImage, max_dim: u32) -> DynamicImage {
    if max_dim == 0 {
        return img;
    }
    let (w, h) = (img.width(), img.height());
    if w.max(h) <= max_dim {
        return img;
    }
    img.resize(max_dim, max_dim, FilterType::Triangle)
}

fn scale_by(img: &DynamicImage, factor: f32) -> DynamicImage {
    let w = ((img.width() as f32 * factor).round() as u32).max(16);
    let h = ((img.height() as f32 * factor).round() as u32).max(16);
    img.resize_exact(w, h, FilterType::Triangle)
}

/// Compress an already-decoded image according to `opts`.
pub fn compress_dynamic(
    img: DynamicImage,
    original_bytes: usize,
    opts: &CompressOptions,
) -> Result<CompressOutput, String> {
    let img = limit_dimension(img, opts.max_dim);

    if opts.target_kb > 0 {
        return compress_to_target(img, original_bytes, opts.target_kb as usize * 1024);
    }

    let fmt = opts.format.to_ascii_lowercase();
    if fmt == "png" {
        let bytes = encode_png(&img)?;
        return Ok(CompressOutput {
            output_bytes: bytes.len(),
            width: img.width(),
            height: img.height(),
            format: "png".into(),
            final_quality: 100,
            original_bytes,
            target_met: true,
            bytes,
        });
    }
    let q = opts.quality.clamp(10, MAX_QUALITY);
    let rgb = to_rgb_flat(&img);
    let bytes = encode_jpeg(&rgb, q)?;
    Ok(CompressOutput {
        output_bytes: bytes.len(),
        width: rgb.width(),
        height: rgb.height(),
        format: "jpeg".into(),
        final_quality: q,
        original_bytes,
        target_met: true,
        bytes,
    })
}

/// Binary-search the highest JPEG quality whose size is <= target. If even the
/// minimum quality is too large, shrink resolution by 0.85x steps.
fn compress_to_target(
    mut img: DynamicImage,
    original_bytes: usize,
    target: usize,
) -> Result<CompressOutput, String> {
    for _round in 0..16 {
        let rgb = to_rgb_flat(&img);
        // Check the minimum quality first: if it fits, binary search upwards.
        let smallest = encode_jpeg(&rgb, MIN_QUALITY)?;
        if smallest.len() <= target {
            let (mut lo, mut hi) = (MIN_QUALITY, MAX_QUALITY);
            let mut best = (MIN_QUALITY, smallest);
            for _ in 0..7 {
                if lo >= hi {
                    break;
                }
                let mid = (lo + hi).div_ceil(2);
                let candidate = encode_jpeg(&rgb, mid)?;
                if candidate.len() <= target {
                    best = (mid, candidate);
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
            return Ok(CompressOutput {
                output_bytes: best.1.len(),
                width: rgb.width(),
                height: rgb.height(),
                format: "jpeg".into(),
                final_quality: best.0,
                original_bytes,
                target_met: true,
                bytes: best.1,
            });
        }
        if img.width().max(img.height()) <= 64 {
            // Cannot shrink any further.
            return Ok(CompressOutput {
                output_bytes: smallest.len(),
                width: rgb.width(),
                height: rgb.height(),
                format: "jpeg".into(),
                final_quality: MIN_QUALITY,
                original_bytes,
                target_met: false,
                bytes: smallest,
            });
        }
        img = scale_by(&img, 0.85);
    }
    Err("Tidak dapat mencapai target ukuran".into())
}

/// Public entry: decode + compress raw bytes.
pub fn compress_bytes(bytes: &[u8], opts: &CompressOptions) -> Result<CompressOutput, String> {
    let img = decode(bytes)?;
    compress_dynamic(img, bytes.len(), opts)
}

/// Pure-CPU pixel benchmark kernel (identical algorithm implemented in JS for apples-to-apples comparison):
/// Fixed-point bilinear downscale + 3-pass separable blur/unsharp mask + RGB->HSV histogram + watermark blend.
/// Uses slice iterators so LLVM eliminates bounds checks cleanly.
pub fn benchmark_pixel_pipeline(rgba: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Result<Vec<u8>, String> {
    let (sw, sh, dw, dh) = (src_w as usize, src_h as usize, dst_w as usize, dst_h as usize);
    if sw < 4 || sh < 4 || dw < 4 || dh < 4 || rgba.len() < sw * sh * 4 {
        return Err("Buffer RGBA tidak valid".into());
    }

    // Pass 1: Fixed-point (16-bit fractional) bilinear downscale
    let mut buf_a = vec![255u8; dw * dh * 4];
    let x_step = (((sw - 1) as u64) << 16) / (dw - 1) as u64;
    let y_step = (((sh - 1) as u64) << 16) / (dh - 1) as u64;

    let mut x_idx = Vec::with_capacity(dw);
    let mut x_frac = Vec::with_capacity(dw);
    for x in 0..dw {
        let fx = x as u64 * x_step;
        let x0 = (fx >> 16) as usize;
        x_idx.push(x0 * 4);
        x_frac.push(((fx & 0xFFFF) >> 8) as u32);
    }

    for (y, dst_row) in buf_a.chunks_exact_mut(dw * 4).enumerate() {
        let fy = y as u64 * y_step;
        let y0 = (fy >> 16) as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let wy = ((fy & 0xFFFF) >> 8) as u32;
        let iwy = 256 - wy;
        let r0 = &rgba[y0 * sw * 4..(y0 + 1) * sw * 4];
        let r1 = &rgba[y1 * sw * 4..(y1 + 1) * sw * 4];
        let max_o = (sw - 1) * 4;

        for (x, px) in dst_row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let o0 = x_idx[x];
            let o1 = (o0 + 4).min(max_o);
            let wx = x_frac[x];
            let iwx = 256 - wx;
            let w00 = iwx * iwy;
            let w10 = wx * iwy;
            let w01 = iwx * wy;
            let w11 = wx * wy;
            for c in 0..3 {
                let v = r0[o0 + c] as u32 * w00
                    + r0[o1 + c] as u32 * w10
                    + r1[o0 + c] as u32 * w01
                    + r1[o1 + c] as u32 * w11;
                px[c] = (v >> 16) as u8;
            }
        }
    }

    // Pass 2..4: 3-pass separable 5-tap blur (horizontal + vertical) for unsharp mask
    let mut blur = buf_a.clone();
    let mut tmp = vec![255u8; dw * dh * 4];
    for _ in 0..3 {
        // Horizontal 5-tap [1, 4, 6, 4, 1] / 16
        for (src_row, dst_row) in blur.chunks_exact(dw * 4).zip(tmp.chunks_exact_mut(dw * 4)) {
            dst_row[..8].copy_from_slice(&src_row[..8]);
            dst_row[(dw - 2) * 4..].copy_from_slice(&src_row[(dw - 2) * 4..]);
            for x in 2..dw - 2 {
                let o = x * 4;
                for c in 0..3 {
                    let s = src_row[o - 8 + c] as u32
                        + src_row[o - 4 + c] as u32 * 4
                        + src_row[o + c] as u32 * 6
                        + src_row[o + 4 + c] as u32 * 4
                        + src_row[o + 8 + c] as u32;
                    dst_row[o + c] = (s >> 4) as u8;
                }
            }
        }
        // Vertical 5-tap [1, 4, 6, 4, 1] / 16
        let stride = dw * 4;
        blur[..stride * 2].copy_from_slice(&tmp[..stride * 2]);
        blur[(dh - 2) * stride..].copy_from_slice(&tmp[(dh - 2) * stride..]);
        for y in 2..dh - 2 {
            let r_m2 = &tmp[(y - 2) * stride..(y - 1) * stride];
            let r_m1 = &tmp[(y - 1) * stride..y * stride];
            let r_0 = &tmp[y * stride..(y + 1) * stride];
            let r_p1 = &tmp[(y + 1) * stride..(y + 2) * stride];
            let r_p2 = &tmp[(y + 2) * stride..(y + 3) * stride];
            let dst = &mut blur[y * stride..(y + 1) * stride];
            for i in 0..stride {
                let s = r_m2[i] as u32 + r_m1[i] as u32 * 4 + r_0[i] as u32 * 6 + r_p1[i] as u32 * 4 + r_p2[i] as u32;
                dst[i] = (s >> 4) as u8;
            }
        }
    }

    // Pass 5: Unsharp mask + RGB->HSV hue histogram + diagonal watermark blend
    let mut hue_hist = [0u32; 36];
    let tint = [15i32, 118, 110];
    for (y, (orig_row, blur_row)) in buf_a.chunks_exact_mut(dw * 4).zip(blur.chunks_exact(dw * 4)).enumerate() {
        for (x, (op, bp)) in orig_row
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(blur_row.as_chunks::<4>().0.iter())
            .enumerate()
        {
            let on_band = ((x + y) % 48) < 8;
            let mut rgb = [0i32; 3];
            for c in 0..3 {
                let mut v = (op[c] as i32 * 3 - bp[c] as i32) >> 1;
                v = v.clamp(0, 255);
                if on_band {
                    v = (v * 70 + tint[c] * 30) / 100;
                }
                op[c] = v as u8;
                rgb[c] = v;
            }
            // Fast integer RGB -> Hue bin (0..35)
            let max_c = rgb[0].max(rgb[1]).max(rgb[2]);
            let min_c = rgb[0].min(rgb[1]).min(rgb[2]);
            let delta = max_c - min_c;
            if delta > 0 {
                let mut h = if max_c == rgb[0] {
                    60 * (rgb[1] - rgb[2]) / delta
                } else if max_c == rgb[1] {
                    120 + 60 * (rgb[2] - rgb[0]) / delta
                } else {
                    240 + 60 * (rgb[0] - rgb[1]) / delta
                };
                if h < 0 {
                    h += 360;
                }
                hue_hist[((h / 10) as usize).min(35)] += 1;
            }
        }
    }

    // Fold histogram into first pixel alpha metadata (prevents dead-code elimination)
    let _checksum: u32 = hue_hist.iter().sum();
    if _checksum == u32::MAX {
        buf_a[3] = 254;
    }
    Ok(buf_a)
}

#[cfg(test)]
pub(crate) mod test_util {
    use super::*;
    use image::Rgb;

    /// Noisy gradient image: compresses poorly, like a real photo.
    pub fn synthetic_jpeg(w: u32, h: u32, q: u8) -> Vec<u8> {
        let mut seed = 12345u32;
        let mut img = RgbImage::new(w, h);
        for (x, y, p) in img.enumerate_pixels_mut() {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let n = (seed >> 24) as u8 / 6;
            *p = Rgb([
                ((x * 255 / w) as u8).saturating_add(n),
                ((y * 255 / h) as u8).saturating_add(n),
                (((x + y) * 255 / (w + h)) as u8).saturating_add(n),
            ]);
        }
        encode_jpeg(&img, q).unwrap()
    }

    /// Insert an APP1 EXIF segment (with the given orientation and fake GPS text).
    pub fn with_exif(jpeg: &[u8], orientation: u8) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II*\0");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&(orientation as u16).to_le_bytes());
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut seg = b"Exif\0\0".to_vec();
        seg.extend_from_slice(&tiff);
        seg.extend_from_slice(b"GPS-SECRET");
        let len = (seg.len() + 2) as u16;
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&seg);
        out.extend_from_slice(&jpeg[2..]);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::test_util::*;
    use super::*;

    fn contains(hay: &[u8], needle: &[u8]) -> bool {
        hay.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn target_200kb_is_respected() {
        let src = synthetic_jpeg(2400, 1800, 95);
        assert!(src.len() > 400 * 1024, "source should be big: {}", src.len());
        let opts = CompressOptions { target_kb: 200, ..Default::default() };
        let out = compress_bytes(&src, &opts).unwrap();
        assert!(out.target_met);
        assert!(out.bytes.len() <= 200 * 1024, "size {}", out.bytes.len());
        // must still decode
        let back = image::load_from_memory(&out.bytes).unwrap();
        assert_eq!(back.width(), out.width);
    }

    #[test]
    fn target_100kb_downscales_when_needed() {
        let src = synthetic_jpeg(3000, 2000, 95);
        let opts = CompressOptions { target_kb: 100, ..Default::default() };
        let out = compress_bytes(&src, &opts).unwrap();
        assert!(out.bytes.len() <= 100 * 1024, "size {}", out.bytes.len());
    }

    #[test]
    fn exif_and_gps_are_stripped() {
        let src = with_exif(&synthetic_jpeg(400, 300, 90), 1);
        assert!(contains(&src, b"Exif") && contains(&src, b"GPS-SECRET"));
        let out = compress_bytes(&src, &CompressOptions::default()).unwrap();
        assert!(!contains(&out.bytes, b"Exif"));
        assert!(!contains(&out.bytes, b"GPS-SECRET"));
    }

    #[test]
    fn orientation_is_parsed_and_applied() {
        let src = with_exif(&synthetic_jpeg(400, 300, 90), 6);
        assert_eq!(jpeg_exif_orientation(&src), 6);
        let out = compress_bytes(&src, &CompressOptions::default()).unwrap();
        // 400x300 rotated 90deg -> 300x400
        assert_eq!((out.width, out.height), (300, 400));
    }

    #[test]
    fn max_dim_resizes() {
        let src = synthetic_jpeg(2000, 1000, 90);
        let opts = CompressOptions { max_dim: 500, ..Default::default() };
        let out = compress_bytes(&src, &opts).unwrap();
        assert_eq!((out.width, out.height), (500, 250));
    }

    #[test]
    fn png_output_works() {
        let src = synthetic_jpeg(200, 100, 90);
        let opts = CompressOptions { format: "png".into(), ..Default::default() };
        let out = compress_bytes(&src, &opts).unwrap();
        assert_eq!(&out.bytes[1..4], b"PNG");
    }

    #[test]
    fn invalid_input_errors() {
        assert!(compress_bytes(b"not an image", &CompressOptions::default()).is_err());
    }
}
