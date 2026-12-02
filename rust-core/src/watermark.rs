//! Text watermark rendering (diagonal repeat / center / corner) using ab_glyph.

use crate::image_ops::{self, CompressOptions, CompressOutput};
use ab_glyph::{point, Font, FontRef, PxScale, ScaleFont};
use image::RgbImage;
use serde::Deserialize;

static FONT_BYTES: &[u8] = include_bytes!("../assets/font.ttf");

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct WatermarkOptions {
    pub text: String,
    /// "diagonal_repeat" | "center" | "corner"
    pub pattern: String,
    /// -45..=45 degrees (negative = rising to the right)
    pub angle_deg: f32,
    /// 0.0..=1.0
    pub opacity: f32,
    /// Font size relative to an 800px reference (scaled with the image)
    pub font_size: f32,
    pub color_hex: String,
    /// Gap between repeated texts (reference px)
    pub spacing: f32,
}

impl Default for WatermarkOptions {
    fn default() -> Self {
        Self {
            text: "KHUSUS VERIFIKASI".into(),
            pattern: "diagonal_repeat".into(),
            angle_deg: -30.0,
            opacity: 0.35,
            font_size: 28.0,
            color_hex: "#dc2626".into(),
            spacing: 60.0,
        }
    }
}

pub fn parse_hex(s: &str) -> [u8; 3] {
    let h = s.trim().trim_start_matches('#');
    let h = if h.len() == 3 {
        h.chars().flat_map(|c| [c, c]).collect::<String>()
    } else {
        h.to_string()
    };
    if h.len() != 6 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return [220, 38, 38];
    }
    let p = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).unwrap_or(0);
    [p(0), p(2), p(4)]
}

struct Mask {
    w: usize,
    h: usize,
    data: Vec<f32>,
}

impl Mask {
    fn get(&self, x: i32, y: i32) -> f32 {
        if x < 0 || y < 0 || x as usize >= self.w || y as usize >= self.h {
            0.0
        } else {
            self.data[y as usize * self.w + x as usize]
        }
    }
    fn sample(&self, fx: f32, fy: f32) -> f32 {
        let x0 = fx.floor();
        let y0 = fy.floor();
        let tx = fx - x0;
        let ty = fy - y0;
        let (x0, y0) = (x0 as i32, y0 as i32);
        let a = self.get(x0, y0) * (1.0 - tx) + self.get(x0 + 1, y0) * tx;
        let b = self.get(x0, y0 + 1) * (1.0 - tx) + self.get(x0 + 1, y0 + 1) * tx;
        a * (1.0 - ty) + b * ty
    }
}

fn render_text_mask(text: &str, px: f32) -> Result<Mask, String> {
    let font = FontRef::try_from_slice(FONT_BYTES).map_err(|e| format!("Font error: {e}"))?;
    let scale = PxScale::from(px.max(6.0));
    let sf = font.as_scaled(scale);
    let ascent = sf.ascent();
    let descent = sf.descent();
    let mut x = 2.0f32;
    let mut glyphs = Vec::new();
    let mut prev = None;
    for c in text.chars() {
        let id = sf.glyph_id(c);
        if let Some(p) = prev {
            x += sf.kern(p, id);
        }
        glyphs.push(id.with_scale_and_position(scale, point(x, ascent + 1.0)));
        x += sf.h_advance(id);
        prev = Some(id);
    }
    let w = (x.ceil() as usize + 3).max(4);
    let h = ((ascent - descent).ceil() as usize + 4).max(4);
    let mut data = vec![0.0f32; w * h];
    for g in glyphs {
        if let Some(o) = font.outline_glyph(g) {
            let b = o.px_bounds();
            o.draw(|gx, gy, c| {
                let px = b.min.x as i32 + gx as i32;
                let py = b.min.y as i32 + gy as i32;
                if px >= 0 && py >= 0 && (px as usize) < w && (py as usize) < h {
                    let i = py as usize * w + px as usize;
                    data[i] = data[i].max(c);
                }
            });
        }
    }
    Ok(Mask { w, h, data })
}

/// Draw the watermark onto `img` in place.
pub fn draw_watermark(img: &mut RgbImage, opts: &WatermarkOptions) -> Result<(), String> {
    let text = opts.text.trim();
    if text.is_empty() {
        return Ok(());
    }
    let (w, h) = img.dimensions();
    let ref_scale = w.min(h) as f32 / 800.0;
    let px = (opts.font_size * ref_scale).max(8.0);
    let mask = render_text_mask(text, px)?;
    let color = parse_hex(&opts.color_hex);
    let opacity = opts.opacity.clamp(0.0, 1.0);
    let theta = opts.angle_deg.clamp(-90.0, 90.0).to_radians();
    let (sin, cos) = theta.sin_cos();
    let (tw, th) = (mask.w as f32, mask.h as f32);
    let gap = (opts.spacing * ref_scale).max(0.0);
    let (cell_w, cell_h) = (tw + gap, th + gap * 0.6);

    // Center of the pattern in image space.
    let (cx, cy) = match opts.pattern.as_str() {
        "corner" => {
            let margin = 24.0 * ref_scale;
            (w as f32 - margin - tw / 2.0, h as f32 - margin - th / 2.0)
        }
        "top" => (w as f32 / 2.0, h as f32 * 0.16),
        "bottom" => (w as f32 / 2.0, h as f32 * 0.84),
        _ => (w as f32 / 2.0, h as f32 / 2.0),
    };
    let repeat = opts.pattern == "diagonal_repeat" || opts.pattern.is_empty();

    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            let u = dx * cos + dy * sin;
            let v = -dx * sin + dy * cos;
            let cov = if repeat {
                let row = (v / cell_h).floor();
                let shift = if (row as i64).rem_euclid(2) == 1 { cell_w / 2.0 } else { 0.0 };
                let iu = (u + shift).rem_euclid(cell_w);
                let iv = v.rem_euclid(cell_h);
                if iu < tw && iv < th {
                    mask.sample(iu, iv)
                } else {
                    0.0
                }
            } else {
                let iu = u + tw / 2.0;
                let iv = v + th / 2.0;
                if iu >= 0.0 && iv >= 0.0 && iu < tw && iv < th {
                    mask.sample(iu, iv)
                } else {
                    0.0
                }
            };
            if cov > 0.0 {
                let a = (cov * opacity).min(1.0);
                let p = img.get_pixel_mut(x, y);
                for c in 0..3 {
                    p[c] = (p[c] as f32 * (1.0 - a) + color[c] as f32 * a).round() as u8;
                }
            }
        }
    }
    Ok(())
}

/// Decode -> (resize) -> watermark -> compress. EXIF is dropped.
pub fn watermark_bytes(
    bytes: &[u8],
    wm: &WatermarkOptions,
    compress: &CompressOptions,
) -> Result<CompressOutput, String> {
    let img = image_ops::decode(bytes)?;
    let img = image_ops::limit_dimension(img, compress.max_dim);
    let mut rgb = image_ops::to_rgb_flat(&img);
    draw_watermark(&mut rgb, wm)?;
    let mut c = compress.clone();
    c.max_dim = 0; // already applied
    image_ops::compress_dynamic(image::DynamicImage::ImageRgb8(rgb), bytes.len(), &c)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_ops::test_util::synthetic_jpeg;

    #[test]
    fn hex_parsing() {
        assert_eq!(parse_hex("#ff0000"), [255, 0, 0]);
        assert_eq!(parse_hex("0f0"), [0, 255, 0]);
        assert_eq!(parse_hex("zzz"), [220, 38, 38]);
    }

    #[test]
    fn watermark_changes_pixels_but_keeps_dimensions() {
        let src = synthetic_jpeg(800, 600, 90);
        let plain = image_ops::decode(&src).unwrap().to_rgb8();
        for pattern in ["diagonal_repeat", "center", "corner"] {
            let mut img = plain.clone();
            let wm = WatermarkOptions { pattern: pattern.into(), opacity: 0.8, ..Default::default() };
            draw_watermark(&mut img, &wm).unwrap();
            assert_eq!(img.dimensions(), plain.dimensions());
            let changed = img.pixels().zip(plain.pixels()).filter(|(a, b)| a != b).count();
            assert!(changed > 200, "{pattern}: only {changed} px changed");
        }
    }

    #[test]
    fn empty_text_is_noop() {
        let src = synthetic_jpeg(100, 100, 90);
        let plain = image_ops::decode(&src).unwrap().to_rgb8();
        let mut img = plain.clone();
        draw_watermark(&mut img, &WatermarkOptions { text: "  ".into(), ..Default::default() }).unwrap();
        assert_eq!(img, plain);
    }

    #[test]
    fn watermark_and_compress_to_target() {
        let src = synthetic_jpeg(2000, 1500, 95);
        let c = CompressOptions { target_kb: 200, ..Default::default() };
        let out = watermark_bytes(&src, &WatermarkOptions::default(), &c).unwrap();
        assert!(out.bytes.len() <= 200 * 1024);
        assert!(out.target_met);
    }
}
