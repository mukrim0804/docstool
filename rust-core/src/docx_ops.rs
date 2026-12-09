//! Layout-preserving client-side DOCX <-> PDF engine in pure Rust:
//! - `build_docx`: creates rich OOXML (.docx) with exact page size/margins, per-run font/size/bold/italic/color,
//!   alignment (left/center/right/justify), left indent, right-aligned tab stops (e.g., CV title + right date),
//!   horizontal divider borders, paragraph spacing, and optional scanned-page images.
//! - `docx_to_pdf`: parses .docx (alignment, right tabs, borders, indents, mixed bold/italic runs, tables, images)
//!   into crisp, selectable vector PDF.

use crate::image_ops::{self, encode_jpeg, to_rgb_flat};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MM_TO_PT: f32 = 72.0 / 25.4;

// ======================= PDF -> DOCX (Rich Layout OOXML Builder) =======================

#[derive(Debug, Clone, Deserialize)]
pub struct DocxInput {
    pub pages: Vec<DocxPage>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DocxPage {
    #[serde(default)]
    pub paragraphs: Vec<DocxParagraph>,
    /// Unified ordered blocks (paragraphs, real tables, inline figures). Takes precedence over `paragraphs` when non-empty.
    #[serde(default)]
    pub blocks: Vec<DocxBlock>,
    /// Page geometry in PDF points (defaults to A4 595.28 x 841.89)
    #[serde(default = "default_a4_w")]
    pub width_pt: f32,
    #[serde(default = "default_a4_h")]
    pub height_pt: f32,
    #[serde(default = "default_margin_pt")]
    pub margin_left_pt: f32,
    #[serde(default = "default_margin_pt")]
    pub margin_right_pt: f32,
    #[serde(default = "default_margin_pt")]
    pub margin_top_pt: f32,
    #[serde(default = "default_margin_pt")]
    pub margin_bottom_pt: f32,
    pub image_index: Option<usize>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DocxBlock {
    Paragraph(DocxParagraph),
    Table(DocxTable),
    Image {
        image_index: usize,
        width_pt: f32,
        height_pt: f32,
        #[serde(default = "default_center")]
        align: String,
    },
}

fn default_center() -> String { "center".into() }

#[derive(Debug, Clone, Deserialize)]
pub struct DocxTable {
    pub rows: Vec<Vec<DocxTableCell>>,
    #[serde(default)]
    pub col_widths_pt: Vec<f32>,
    #[serde(default = "default_center")]
    pub align: String,
    #[serde(default)]
    pub has_vertical_borders: bool,
    #[serde(default)]
    pub space_before_pt: f32,
    #[serde(default)]
    pub space_after_pt: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DocxTableCell {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub runs: Vec<DocxRun>,
    #[serde(default = "default_left")]
    pub align: String,
    #[serde(default)]
    pub is_header: bool,
}

fn default_a4_w() -> f32 { 595.28 }
fn default_a4_h() -> f32 { 841.89 }
fn default_margin_pt() -> f32 { 48.0 }

#[derive(Debug, Clone, Deserialize)]
pub struct DocxRun {
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub size_pt: f32,
    #[serde(default)]
    pub font: String,
    #[serde(default)]
    pub color: String, // hex without '#' or with '#'
    /// If true, emit a <w:tab/> right before this run's text
    #[serde(default)]
    pub tab_before: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DocxTabStop {
    /// "left" | "right" | "center"
    #[serde(default = "default_left")]
    pub align: String,
    /// Position from left text margin in PDF points
    pub pos_pt: f32,
}

fn default_left() -> String { "left".into() }

#[derive(Debug, Clone, Deserialize)]
pub struct DocxParagraph {
    /// Legacy plain text fallback if `runs` is empty
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub runs: Vec<DocxRun>,
    #[serde(default)]
    pub heading: u8, // 0 = normal, 1 = H1, 2 = H2
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    /// "left" | "center" | "right" | "both"
    #[serde(default = "default_left")]
    pub align: String,
    #[serde(default)]
    pub indent_left_pt: f32,
    #[serde(default)]
    pub space_before_pt: f32,
    #[serde(default)]
    pub space_after_pt: f32,
    #[serde(default)]
    pub line_spacing_pt: f32,
    #[serde(default)]
    pub bottom_border: bool,
    #[serde(default)]
    pub border_color: String,
    #[serde(default)]
    pub tabs: Vec<DocxTabStop>,
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\x00'..='\x08' | '\x0B' | '\x0C' | '\x0E'..='\x1F' => {}
            _ => out.push(c),
        }
    }
    out
}

fn clean_hex_color(s: &str) -> Option<String> {
    let h = s.trim().trim_start_matches('#');
    if h.len() == 6 && h.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(h.to_ascii_uppercase())
    } else {
        None
    }
}

fn pt_to_twips(pt: f32) -> i32 {
    (pt * 20.0).round() as i32
}

fn emit_runs(body: &mut String, runs: &[DocxRun]) {
    for run in runs {
        body.push_str("<w:r><w:rPr>");
        let font_name = if run.font.trim().is_empty() { "Arial" } else { run.font.trim() };
        let fe = xml_escape(font_name);
        body.push_str(&format!(r#"<w:rFonts w:ascii="{fe}" w:hAnsi="{fe}" w:cs="{fe}"/>"#));
        if run.bold {
            body.push_str("<w:b/>");
        }
        if run.italic {
            body.push_str("<w:i/>");
        }
        if let Some(col) = clean_hex_color(&run.color) {
            body.push_str(&format!(r#"<w:color w:val="{col}"/>"#));
        }
        let sz_half = ((if run.size_pt > 4.0 { run.size_pt } else { 10.5 }) * 2.0).round() as u32;
        body.push_str(&format!(r#"<w:sz w:val="{sz_half}"/><w:szCs w:val="{sz_half}"/>"#));
        body.push_str("</w:rPr>");
        if run.tab_before {
            body.push_str("<w:tab/>");
        }
        body.push_str(r#"<w:t xml:space="preserve">"#);
        body.push_str(&xml_escape(&run.text));
        body.push_str("</w:t></w:r>");
    }
}

fn emit_paragraph(body: &mut String, p: &DocxParagraph) -> bool {
    let runs: Vec<DocxRun> = if !p.runs.is_empty() {
        p.runs.clone()
    } else if !p.text.trim().is_empty() {
        vec![DocxRun {
            text: p.text.trim().to_string(),
            bold: p.bold || p.heading > 0,
            italic: p.italic,
            size_pt: match p.heading {
                1 => 16.0,
                2 => 13.0,
                _ => 10.5,
            },
            font: String::new(),
            color: String::new(),
            tab_before: false,
        }]
    } else {
        return false;
    };

    body.push_str("<w:p><w:pPr>");
    let jc = match p.align.as_str() {
        "center" => Some("center"),
        "right" => Some("right"),
        "both" | "justify" => Some("both"),
        _ => None,
    };
    if let Some(j) = jc {
        body.push_str(&format!(r#"<w:jc w:val="{j}"/>"#));
    }
    if p.bottom_border {
        let col = clean_hex_color(&p.border_color).unwrap_or_else(|| "1E293B".into());
        body.push_str(&format!(
            r#"<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="3" w:color="{col}"/></w:pBdr>"#
        ));
    }
    if !p.tabs.is_empty() {
        body.push_str("<w:tabs>");
        for t in &p.tabs {
            let val = match t.align.as_str() {
                "right" => "right",
                "center" => "center",
                _ => "left",
            };
            let pos = pt_to_twips(t.pos_pt.max(10.0));
            body.push_str(&format!(r#"<w:tab w:val="{val}" w:pos="{pos}"/>"#));
        }
        body.push_str("</w:tabs>");
    }
    let before = pt_to_twips(p.space_before_pt.clamp(0.0, 72.0));
    let after = pt_to_twips(p.space_after_pt.clamp(0.0, 72.0));
    if p.line_spacing_pt > 6.0 {
        let line = pt_to_twips(p.line_spacing_pt.clamp(8.0, 48.0));
        body.push_str(&format!(
            r#"<w:spacing w:before="{before}" w:after="{after}" w:line="{line}" w:lineRule="atLeast"/>"#
        ));
    } else {
        body.push_str(&format!(
            r#"<w:spacing w:before="{before}" w:after="{after}" w:line="264" w:lineRule="auto"/>"#
        ));
    }
    if p.indent_left_pt > 2.0 {
        let ind = pt_to_twips(p.indent_left_pt.clamp(0.0, 240.0));
        body.push_str(&format!(r#"<w:ind w:left="{ind}"/>"#));
    }
    body.push_str("</w:pPr>");
    emit_runs(body, &runs);
    body.push_str("</w:p>");
    true
}

fn emit_table(body: &mut String, t: &DocxTable, max_content_w_pt: f32) -> bool {
    if t.rows.is_empty() {
        return false;
    }
    let col_count = t.rows.iter().map(|r| r.len()).max().unwrap_or(0);
    if col_count == 0 {
        return false;
    }

    // Compute normalized column widths (fit within page content width)
    let mut widths: Vec<f32> = if t.col_widths_pt.len() == col_count {
        t.col_widths_pt.iter().map(|w| w.max(36.0)).collect()
    } else {
        vec![(max_content_w_pt / col_count as f32).max(40.0); col_count]
    };
    let sum_w: f32 = widths.iter().sum();
    if sum_w > max_content_w_pt {
        let scale = max_content_w_pt / sum_w;
        for w in &mut widths {
            *w *= scale;
        }
    }
    let total_tw = pt_to_twips(widths.iter().sum::<f32>());
    let jc = match t.align.as_str() {
        "right" => "right",
        "left" => "left",
        _ => "center",
    };

    // Border style: full grid when PDF had vertical borders, clean academic horizontal + subtle inner grid otherwise
    let inner_v = if t.has_vertical_borders {
        r#"<w:insideV w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>"#
    } else {
        r#"<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>"#
    };
    let side_b = if t.has_vertical_borders {
        r#"<w:left w:val="single" w:sz="6" w:space="0" w:color="64748B"/><w:right w:val="single" w:sz="6" w:space="0" w:color="64748B"/>"#
    } else {
        r#"<w:left w:val="none"/><w:right w:val="none"/>"#
    };

    if t.space_before_pt > 2.0 {
        let sb = pt_to_twips(t.space_before_pt.min(24.0));
        body.push_str(&format!(r#"<w:p><w:pPr><w:spacing w:before="0" w:after="{sb}" w:line="40" w:lineRule="exact"/></w:pPr></w:p>"#));
    }

    body.push_str(&format!(
        r#"<w:tbl><w:tblPr><w:tblW w:w="{total_tw}" w:type="dxa"/><w:jc w:val="{jc}"/><w:tblBorders><w:top w:val="single" w:sz="8" w:space="0" w:color="334155"/><w:bottom w:val="single" w:sz="8" w:space="0" w:color="334155"/>{side_b}<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>{inner_v}</w:tblBorders><w:tblCellMar><w:top w:w="65" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="65" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>"#
    ));
    for w in &widths {
        body.push_str(&format!(r#"<w:gridCol w:w="{}"/>"#, pt_to_twips(*w)));
    }
    body.push_str("</w:tblGrid>");

    for (ri, row) in t.rows.iter().enumerate() {
        let is_hdr_row = ri == 0 && row.iter().any(|c| c.is_header);
        body.push_str("<w:tr>");
        if is_hdr_row {
            body.push_str("<w:trPr><w:tblHeader/></w:trPr>");
        }
        for (ci, &width) in widths.iter().enumerate().take(col_count) {
            let cell = row.get(ci);
            let cw = pt_to_twips(width);
            let is_hdr = cell.map(|c| c.is_header).unwrap_or(false) || is_hdr_row;
            body.push_str(&format!(r#"<w:tc><w:tcPr><w:tcW w:w="{cw}" w:type="dxa"/><w:vAlign w:val="center"/>"#));
            if is_hdr {
                body.push_str(r#"<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>"#);
                body.push_str(r#"<w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="475569"/></w:tcBorders>"#);
            }
            body.push_str("</w:tcPr>");

            let align = cell.map(|c| c.align.as_str()).unwrap_or("left");
            let cjc = match align {
                "center" => "center",
                "right" => "right",
                _ => "left",
            };
            body.push_str(&format!(
                r#"<w:p><w:pPr><w:jc w:val="{cjc}"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>"#
            ));
            if let Some(c) = cell {
                if !c.runs.is_empty() {
                    let styled: Vec<DocxRun> = c
                        .runs
                        .iter()
                        .map(|r| {
                            let mut r2 = r.clone();
                            if is_hdr {
                                r2.bold = true;
                            }
                            r2
                        })
                        .collect();
                    emit_runs(body, &styled);
                } else if !c.text.trim().is_empty() {
                    let r = DocxRun {
                        text: c.text.trim().to_string(),
                        bold: is_hdr,
                        italic: false,
                        size_pt: 10.0,
                        font: "Arial".into(),
                        color: String::new(),
                        tab_before: false,
                    };
                    emit_runs(body, &[r]);
                }
            }
            body.push_str("</w:p></w:tc>");
        }
        body.push_str("</w:tr>");
    }
    body.push_str("</w:tbl>");

    if t.space_after_pt > 1.0 {
        let sa = pt_to_twips(t.space_after_pt.min(24.0));
        body.push_str(&format!(r#"<w:p><w:pPr><w:spacing w:before="0" w:after="{sa}" w:line="40" w:lineRule="exact"/></w:pPr></w:p>"#));
    }
    true
}

struct ImagePlacement<'a> {
    w_pt: f32,
    h_pt: f32,
    max_w_pt: f32,
    max_h_pt: f32,
    align: &'a str,
}

fn emit_image<'a>(
    body: &mut String,
    media: &mut Vec<(String, String, &'a [u8])>,
    doc_pr_id: &mut u32,
    bytes: &'a [u8],
    placement: ImagePlacement<'_>,
) {
    let rid = format!("rIdImg{}", media.len() + 1);
    let fname = format!("page{}.jpeg", media.len() + 1);
    media.push((rid.clone(), fname, bytes));

    let scale = (placement.max_w_pt / placement.w_pt.max(1.0))
        .min(placement.max_h_pt / placement.h_pt.max(1.0))
        .min(1.0);
    let cx = ((placement.w_pt.max(1.0) * scale) as f64 * 12_700.0).round() as u64;
    let cy = ((placement.h_pt.max(1.0) * scale) as f64 * 12_700.0).round() as u64;
    let pid = *doc_pr_id;
    *doc_pr_id += 1;
    let jc = match placement.align {
        "left" => "left",
        "right" => "right",
        _ => "center",
    };

    body.push_str(&format!(
        r#"<w:p><w:pPr><w:jc w:val="{jc}"/><w:spacing w:before="80" w:after="80"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{pid}" name="Figure {pid}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="{pid}" name="Figure {pid}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"#
    ));
}

pub fn build_docx(input: &DocxInput, images: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    if input.pages.is_empty() {
        return Err("Tidak ada halaman untuk dijadikan dokumen Word".into());
    }

    let first_page = &input.pages[0];
    let pg_w = pt_to_twips(first_page.width_pt.clamp(200.0, 2000.0));
    let pg_h = pt_to_twips(first_page.height_pt.clamp(200.0, 2500.0));
    let m_left = pt_to_twips(first_page.margin_left_pt.clamp(18.0, 144.0));
    let m_right = pt_to_twips(first_page.margin_right_pt.clamp(18.0, 144.0));
    let m_top = pt_to_twips(first_page.margin_top_pt.clamp(18.0, 144.0));
    let m_bottom = pt_to_twips(first_page.margin_bottom_pt.clamp(18.0, 144.0));

    let mut media: Vec<(String, String, &[u8])> = Vec::new();
    let mut body = String::new();
    let mut doc_pr_id = 1u32;

    for (idx, page) in input.pages.iter().enumerate() {
        if idx > 0 {
            body.push_str(r#"<w:p><w:r><w:br w:type="page"/></w:r></w:p>"#);
        }
        let max_cw = (page.width_pt - page.margin_left_pt - page.margin_right_pt).max(200.0);
        let max_ch = (page.height_pt - page.margin_top_pt - page.margin_bottom_pt).max(200.0);
        let mut wrote_any = false;

        if !page.blocks.is_empty() {
            for blk in &page.blocks {
                match blk {
                    DocxBlock::Paragraph(p) => {
                        if emit_paragraph(&mut body, p) {
                            wrote_any = true;
                        }
                    }
                    DocxBlock::Table(t) => {
                        if emit_table(&mut body, t, max_cw) {
                            wrote_any = true;
                        }
                    }
                    DocxBlock::Image { image_index, width_pt, height_pt, align } => {
                        if let Some(bytes) = images.get(*image_index) {
                            emit_image(
                                &mut body,
                                &mut media,
                                &mut doc_pr_id,
                                bytes,
                                ImagePlacement {
                                    w_pt: *width_pt,
                                    h_pt: *height_pt,
                                    max_w_pt: max_cw,
                                    max_h_pt: max_ch * 0.85,
                                    align,
                                },
                            );
                            wrote_any = true;
                        }
                    }
                }
            }
        } else {
            for p in &page.paragraphs {
                if emit_paragraph(&mut body, p) {
                    wrote_any = true;
                }
            }
        }

        // Scanned page fallback image
        if let Some(img_i) = page.image_index {
            if let Some(bytes) = images.get(img_i) {
                let iw = page.image_width.unwrap_or(1200).max(1) as f32;
                let ih = page.image_height.unwrap_or(1697).max(1) as f32;
                let scale = (max_cw / iw).min(max_ch / ih);
                emit_image(
                    &mut body,
                    &mut media,
                    &mut doc_pr_id,
                    bytes,
                    ImagePlacement {
                        w_pt: iw * scale,
                        h_pt: ih * scale,
                        max_w_pt: max_cw,
                        max_h_pt: max_ch,
                        align: "center",
                    },
                );
                wrote_any = true;
            }
        }

        if !wrote_any {
            body.push_str("<w:p/>");
        }
    }

    let document_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>{body}<w:sectPr><w:pgSz w:w="{pg_w}" w:h="{pg_h}"/><w:pgMar w:top="{m_top}" w:right="{m_right}" w:bottom="{m_bottom}" w:left="{m_left}" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body>
</w:document>"#
    );

    let mut rels = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>"#,
    );
    for (rid, fname, _) in &media {
        rels.push_str(&format!(
            r#"<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{fname}"/>"#
        ));
    }
    rels.push_str("</Relationships>");

    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"#;

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;

    let styles_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>"#;

    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

    let mut add_str = |name: &str, content: &str| -> Result<(), String> {
        zip.start_file(name, deflated).map_err(|e| format!("DOCX ZIP error: {e}"))?;
        zip.write_all(content.as_bytes()).map_err(|e| format!("DOCX ZIP error: {e}"))
    };
    add_str("[Content_Types].xml", content_types)?;
    add_str("_rels/.rels", root_rels)?;
    add_str("word/_rels/document.xml.rels", &rels)?;
    add_str("word/styles.xml", styles_xml)?;
    add_str("word/document.xml", &document_xml)?;
    for (_, fname, bytes) in media {
        zip.start_file(format!("word/media/{fname}"), stored)
            .map_err(|e| format!("DOCX media error: {e}"))?;
        zip.write_all(bytes).map_err(|e| format!("DOCX media error: {e}"))?;
    }

    let cursor = zip.finish().map_err(|e| format!("DOCX finish error: {e}"))?;
    Ok(cursor.into_inner())
}

// ======================= DOCX -> PDF (Layout-Preserving Vector PDF) =======================

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct DocxToPdfOptions {
    /// "a4_portrait" | "a4_landscape" | "f4"
    pub page_size: String,
    pub margin_mm: f32,
}

impl Default for DocxToPdfOptions {
    fn default() -> Self {
        Self { page_size: "a4_portrait".into(), margin_mm: 18.0 }
    }
}

#[derive(Debug, Clone)]
struct ParsedRun {
    text: String,
    bold: bool,
    italic: bool,
    size_pt: Option<f32>,
    tab_before: bool,
}

#[derive(Debug)]
enum Block {
    Paragraph {
        runs: Vec<ParsedRun>,
        heading: u8,
        bullet: bool,
        align: String, // left | center | right | both
        indent_left_pt: f32,
        space_before_pt: Option<f32>,
        space_after_pt: Option<f32>,
        bottom_border: bool,
        has_right_tab: bool,
    },
    Table(Vec<Vec<String>>),
    Image(Vec<u8>),
    PageBreak,
}

fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c == '&' {
            if let Some(semi) = s[i..].find(';') {
                let ent = &s[i + 1..i + semi];
                let decoded = match ent {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some(' '),
                    _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                        u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32)
                    }
                    _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    while let Some(&(ni, _)) = chars.peek() {
                        if ni <= i + semi {
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    continue;
                }
            }
        }
        out.push(c);
    }
    out
}

fn extract_attr(tag: &str, attr: &str) -> Option<String> {
    for q in ['"', '\''] {
        let needle = format!("{attr}={q}");
        if let Some(p) = tag.find(&needle) {
            let rest = &tag[p + needle.len()..];
            if let Some(end) = rest.find(q) {
                return Some(xml_unescape(&rest[..end]));
            }
        }
    }
    None
}

fn parse_rels(xml: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut rest = xml;
    while let Some(pos) = rest.find("<Relationship") {
        rest = &rest[pos..];
        let Some(end) = rest.find('>') else { break };
        let tag = &rest[..=end];
        if let (Some(id), Some(target)) = (extract_attr(tag, "Id"), extract_attr(tag, "Target")) {
            map.insert(id, target);
        }
        rest = &rest[end + 1..];
    }
    map
}

fn find_matching_close(xml: &str, open_tag: &str, close_tag: &str) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < xml.len() {
        let next_open = xml[i..].find(open_tag).map(|p| i + p);
        let next_close = xml[i..].find(close_tag).map(|p| i + p);
        match (next_open, next_close) {
            (Some(o), Some(c)) if o < c => {
                let after = o + open_tag.len();
                let ch = xml.as_bytes().get(after).copied();
                if matches!(ch, Some(b'>' | b' ' | b'/' | b'\t' | b'\r' | b'\n')) {
                    if let Some(gt) = xml[o..].find('>') {
                        if !xml[o..o + gt + 1].ends_with("/>") {
                            depth += 1;
                        }
                        i = o + gt + 1;
                        continue;
                    }
                }
                i = after;
            }
            (_, Some(c)) => {
                if depth <= 1 {
                    return Some(c + close_tag.len());
                }
                depth -= 1;
                i = c + close_tag.len();
            }
            _ => return None,
        }
    }
    None
}

fn tag_flag_on(xml: &str, tag: &str) -> bool {
    let open = format!("<{tag}");
    let mut rest = xml;
    while let Some(p) = rest.find(&open) {
        let ch = rest.as_bytes().get(p + open.len()).copied();
        if matches!(ch, Some(b'>' | b' ' | b'/')) {
            if let Some(gt) = rest[p..].find('>') {
                let slice = &rest[p..=p + gt];
                if let Some(v) = extract_attr(slice, "w:val") {
                    return v != "0" && !v.eq_ignore_ascii_case("false");
                }
                return true;
            }
        }
        rest = &rest[p + open.len()..];
    }
    false
}

fn extract_tag_attr(xml: &str, tag: &str, attr: &str) -> Option<String> {
    let open = format!("<{tag}");
    let mut rest = xml;
    while let Some(p) = rest.find(&open) {
        let ch = rest.as_bytes().get(p + open.len()).copied();
        if matches!(ch, Some(b'>' | b' ' | b'/')) {
            if let Some(gt) = rest[p..].find('>') {
                return extract_attr(&rest[p..=p + gt], attr);
            }
        }
        rest = &rest[p + open.len()..];
    }
    None
}

struct ParsedParagraph {
    runs: Vec<ParsedRun>,
    heading: u8,
    bullet: bool,
    align: String,
    indent_left_pt: f32,
    space_before_pt: Option<f32>,
    space_after_pt: Option<f32>,
    bottom_border: bool,
    has_right_tab: bool,
    page_break: bool,
    embeds: Vec<String>,
}

fn parse_paragraph(pxml: &str) -> ParsedParagraph {
    let mut heading = 0u8;
    let mut bullet = false;
    let mut align = "left".to_string();
    let mut indent_left_pt = 0.0f32;
    let mut space_before_pt = None;
    let mut space_after_pt = None;
    let mut bottom_border = false;
    let mut has_right_tab = false;
    let mut page_break = false;
    let mut embeds = Vec::new();

    if let Some(ppr_pos) = pxml.find("<w:pPr") {
        if let Some(ppr_len) = find_matching_close(&pxml[ppr_pos..], "<w:pPr", "</w:pPr>") {
            let ppr = &pxml[ppr_pos..ppr_pos + ppr_len];
            if ppr.contains("<w:numPr") {
                bullet = true;
            }
            if let Some(val) = extract_tag_attr(ppr, "w:pStyle", "w:val") {
                let v = val.to_ascii_lowercase();
                if v.contains("title") || v.contains("heading1") || v == "1" {
                    heading = 1;
                } else if v.contains("heading2") || v.contains("subtitle") || v == "2" {
                    heading = 2;
                } else if v.contains("heading") {
                    heading = 3;
                }
            }
            if let Some(jc) = extract_tag_attr(ppr, "w:jc", "w:val") {
                align = jc.to_ascii_lowercase();
            }
            if let Some(ind) = extract_tag_attr(ppr, "w:ind", "w:left") {
                if let Ok(tw) = ind.parse::<f32>() {
                    indent_left_pt = (tw / 20.0).max(0.0);
                }
            }
            if let Some(sb) = extract_tag_attr(ppr, "w:spacing", "w:before") {
                if let Ok(tw) = sb.parse::<f32>() {
                    space_before_pt = Some((tw / 20.0).clamp(0.0, 48.0));
                }
            }
            if let Some(sa) = extract_tag_attr(ppr, "w:spacing", "w:after") {
                if let Ok(tw) = sa.parse::<f32>() {
                    space_after_pt = Some((tw / 20.0).clamp(0.0, 48.0));
                }
            }
            if ppr.contains("<w:pBdr") && ppr.contains("<w:bottom") && !ppr.contains(r#"w:val="none""#) {
                bottom_border = true;
            }
            if ppr.contains("<w:tabs") && ppr.contains(r#"w:val="right""#) {
                has_right_tab = true;
            }
            if ppr.contains("<w:pageBreakBefore") {
                page_break = true;
            }
        }
    }

    if pxml.contains(r#"<w:br w:type="page""#) {
        page_break = true;
    }

    // Parse each <w:r> run individually so bold/italic/size/tabs are preserved
    let mut runs = Vec::new();
    let mut rest = pxml;
    while let Some(rpos) = rest.find("<w:r") {
        let ch = rest.as_bytes().get(rpos + 4).copied();
        if !matches!(ch, Some(b'>' | b' ')) {
            rest = &rest[rpos + 4..];
            continue;
        }
        let slice = &rest[rpos..];
        let Some(rlen) = find_matching_close(slice, "<w:r", "</w:r>") else { break };
        let rxml = &slice[..rlen];

        let mut bold = false;
        let mut italic = false;
        let mut size_pt = None;
        if let Some(rpr_pos) = rxml.find("<w:rPr") {
            if let Some(rpr_len) = find_matching_close(&rxml[rpr_pos..], "<w:rPr", "</w:rPr>") {
                let rpr = &rxml[rpr_pos..rpr_pos + rpr_len];
                bold = tag_flag_on(rpr, "w:b");
                italic = tag_flag_on(rpr, "w:i");
                if let Some(sz) = extract_tag_attr(rpr, "w:sz", "w:val") {
                    if let Ok(hp) = sz.parse::<f32>() {
                        size_pt = Some((hp / 2.0).clamp(6.0, 42.0));
                    }
                }
            }
        }

        let mut text = String::new();
        let mut tab_before = false;
        let mut i = 0;
        let bytes = rxml.as_bytes();
        while i < bytes.len() {
            if bytes[i] == b'<' {
                let Some(rel_end) = rxml[i..].find('>') else { break };
                let tag = &rxml[i..i + rel_end + 1];
                if tag.starts_with("<w:t") && !tag.starts_with("<w:tab") && !tag.ends_with("/>") {
                    let after = i + rel_end + 1;
                    if let Some(close) = rxml[after..].find("</w:t>") {
                        text.push_str(&xml_unescape(&rxml[after..after + close]));
                        i = after + close + 6;
                        continue;
                    }
                } else if tag.starts_with("<w:tab") {
                    if text.is_empty() {
                        tab_before = true;
                    } else {
                        text.push('\t');
                    }
                } else if tag.starts_with("<w:br") && !tag.contains("page") {
                    text.push('\n');
                } else if tag.starts_with("<a:blip") {
                    if let Some(rid) = extract_attr(tag, "r:embed") {
                        embeds.push(rid);
                    }
                }
                i += rel_end + 1;
            } else {
                i += 1;
            }
        }

        if !text.is_empty() || tab_before {
            runs.push(ParsedRun { text, bold, italic, size_pt, tab_before });
        }
        rest = &slice[rlen..];
    }

    ParsedParagraph {
        runs,
        heading,
        bullet,
        align,
        indent_left_pt,
        space_before_pt,
        space_after_pt,
        bottom_border,
        has_right_tab,
        page_break,
        embeds,
    }
}

fn parse_table(tbl_xml: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut rest = tbl_xml;
    while let Some(tr_pos) = rest.find("<w:tr") {
        let after_ch = rest.as_bytes().get(tr_pos + 5).copied();
        if !matches!(after_ch, Some(b'>' | b' ')) {
            rest = &rest[tr_pos + 5..];
            continue;
        }
        let slice = &rest[tr_pos..];
        let Some(tr_len) = find_matching_close(slice, "<w:tr", "</w:tr>") else { break };
        let tr = &slice[..tr_len];
        let mut cells = Vec::new();
        let mut tc_rest = tr;
        while let Some(tc_pos) = tc_rest.find("<w:tc") {
            let ch = tc_rest.as_bytes().get(tc_pos + 5).copied();
            if !matches!(ch, Some(b'>' | b' ')) {
                tc_rest = &tc_rest[tc_pos + 5..];
                continue;
            }
            let tc_slice = &tc_rest[tc_pos..];
            let Some(tc_len) = find_matching_close(tc_slice, "<w:tc", "</w:tc>") else { break };
            let parsed = parse_paragraph(&tc_slice[..tc_len]);
            let t: String = parsed.runs.into_iter().map(|r| r.text).collect();
            cells.push(t.trim().replace('\n', " "));
            tc_rest = &tc_slice[tc_len..];
        }
        if !cells.is_empty() {
            rows.push(cells);
        }
        rest = &slice[tr_len..];
    }
    rows
}

fn parse_docx_blocks(docx_bytes: &[u8]) -> Result<Vec<Block>, String> {
    let mut ar = ZipArchive::new(Cursor::new(docx_bytes))
        .map_err(|_| "File Word (.docx) tidak valid atau rusak. Pastikan format .docx (bukan .doc lama).".to_string())?;

    let mut doc_xml = String::new();
    ar.by_name("word/document.xml")
        .map_err(|_| "Struktur .docx tidak lengkap (word/document.xml tidak ditemukan)".to_string())?
        .read_to_string(&mut doc_xml)
        .map_err(|e| format!("Gagal membaca dokumen Word: {e}"))?;

    let rels_xml = ar
        .by_name("word/_rels/document.xml.rels")
        .ok()
        .and_then(|mut f| {
            let mut s = String::new();
            f.read_to_string(&mut s).ok()?;
            Some(s)
        })
        .unwrap_or_default();
    let rels = parse_rels(&rels_xml);

    let mut media_map: HashMap<String, Vec<u8>> = HashMap::new();
    for (rid, target) in &rels {
        let zip_path = if target.starts_with('/') {
            target.trim_start_matches('/').to_string()
        } else {
            format!("word/{}", target.trim_start_matches("./"))
        };
        if let Ok(mut entry) = ar.by_name(&zip_path) {
            let mut buf = Vec::new();
            if entry.read_to_end(&mut buf).is_ok() {
                media_map.insert(rid.clone(), buf);
            }
        }
    }

    let body = match (doc_xml.find("<w:body"), doc_xml.rfind("</w:body>")) {
        (Some(s), Some(e)) if s < e => {
            let start = doc_xml[s..].find('>').map(|g| s + g + 1).unwrap_or(s);
            &doc_xml[start..e]
        }
        _ => &doc_xml,
    };

    let mut blocks = Vec::new();
    let mut rest = body;
    while !rest.is_empty() {
        let next_p = rest.find("<w:p").filter(|&i| {
            matches!(rest.as_bytes().get(i + 4).copied(), Some(b'>' | b' ' | b'/'))
        });
        let next_tbl = rest.find("<w:tbl").filter(|&i| {
            matches!(rest.as_bytes().get(i + 6).copied(), Some(b'>' | b' '))
        });

        match (next_p, next_tbl) {
            (Some(pi), Some(ti)) if ti < pi => {
                let slice = &rest[ti..];
                if let Some(len) = find_matching_close(slice, "<w:tbl", "</w:tbl>") {
                    let rows = parse_table(&slice[..len]);
                    if !rows.is_empty() {
                        blocks.push(Block::Table(rows));
                    }
                    rest = &slice[len..];
                } else {
                    rest = &slice[6..];
                }
            }
            (Some(pi), _) => {
                let slice = &rest[pi..];
                if let Some(gt) = slice.find('>') {
                    if slice[..=gt].ends_with("/>") {
                        rest = &slice[gt + 1..];
                        continue;
                    }
                }
                if let Some(len) = find_matching_close(slice, "<w:p", "</w:p>") {
                    let pxml = &slice[..len];
                    let ParsedParagraph {
                        runs,
                        heading,
                        bullet,
                        align,
                        indent_left_pt,
                        space_before_pt,
                        space_after_pt,
                        bottom_border,
                        has_right_tab,
                        page_break,
                        embeds,
                    } = parse_paragraph(pxml);
                    if page_break {
                        blocks.push(Block::PageBreak);
                    }
                    let has_text = runs.iter().any(|r| !r.text.trim().is_empty());
                    if has_text || bottom_border {
                        blocks.push(Block::Paragraph {
                            runs,
                            heading,
                            bullet,
                            align,
                            indent_left_pt,
                            space_before_pt,
                            space_after_pt,
                            bottom_border,
                            has_right_tab,
                        });
                    }
                    for rid in embeds {
                        if let Some(img_bytes) = media_map.get(&rid) {
                            blocks.push(Block::Image(img_bytes.clone()));
                        }
                    }
                    rest = &slice[len..];
                } else {
                    rest = &slice[4..];
                }
            }
            (None, Some(ti)) => {
                let slice = &rest[ti..];
                if let Some(len) = find_matching_close(slice, "<w:tbl", "</w:tbl>") {
                    let rows = parse_table(&slice[..len]);
                    if !rows.is_empty() {
                        blocks.push(Block::Table(rows));
                    }
                    rest = &slice[len..];
                } else {
                    break;
                }
            }
            (None, None) => break,
        }
    }

    if blocks.is_empty() {
        return Err("Dokumen Word kosong atau tidak memiliki konten yang dapat dikonversi".into());
    }
    Ok(blocks)
}

fn to_winansi(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len());
    for c in s.chars() {
        let b = match c {
            '\x20'..='\x7E' => c as u8,
            '\u{00A0}' => 0x20,
            '\u{00A1}'..='\u{00FF}' => c as u8,
            '\u{20AC}' => 0x80,
            '\u{201A}' => 0x82,
            '\u{201E}' => 0x84,
            '\u{2026}' => 0x85,
            '\u{2018}' => 0x91,
            '\u{2019}' => 0x92,
            '\u{201C}' => 0x93,
            '\u{201D}' => 0x94,
            '\u{2022}' => 0x95,
            '\u{2013}' => 0x96,
            '\u{2014}' => 0x97,
            '\u{2122}' => 0x99,
            _ => b'?',
        };
        out.push(b);
    }
    out
}

fn char_width_em(c: char) -> f32 {
    match c {
        'i' | 'l' | '!' | '.' | ',' | ':' | ';' | '\'' | '|' | 'I' => 0.28,
        'f' | 'j' | 'r' | 't' | '(' | ')' | '[' | ']' | '-' | '/' => 0.34,
        ' ' => 0.28,
        'm' | 'w' | 'M' | 'W' | '@' | '%' => 0.84,
        'A'..='Z' => 0.68,
        _ => 0.54,
    }
}

fn text_width(s: &str, size: f32) -> f32 {
    s.chars().map(char_width_em).sum::<f32>() * size
}

fn wrap_line(text: &str, font_size: f32, max_width: f32) -> Vec<String> {
    let mut lines = Vec::new();
    for raw in text.split('\n') {
        let mut current = String::new();
        let mut width = 0.0f32;
        for word in raw.split_whitespace() {
            let ww = text_width(word, font_size);
            let space_w = if current.is_empty() { 0.0 } else { 0.28 * font_size };
            if !current.is_empty() && width + space_w + ww > max_width {
                lines.push(current);
                current = String::new();
                width = 0.0;
            }
            if ww > max_width {
                for ch in word.chars() {
                    let cw = char_width_em(ch) * font_size;
                    if !current.is_empty() && width + cw > max_width {
                        lines.push(current);
                        current = String::new();
                        width = 0.0;
                    }
                    current.push(ch);
                    width += cw;
                }
            } else {
                if !current.is_empty() {
                    current.push(' ');
                    width += space_w;
                }
                current.push_str(word);
                width += ww;
            }
        }
        lines.push(current);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

fn font_key(bold: bool, italic: bool) -> &'static [u8] {
    match (bold, italic) {
        (true, true) => b"F4",
        (true, false) => b"F2",
        (false, true) => b"F3",
        (false, false) => b"F1",
    }
}

pub fn docx_to_pdf(docx_bytes: &[u8], opts: &DocxToPdfOptions) -> Result<Vec<u8>, String> {
    let blocks = parse_docx_blocks(docx_bytes)?;
    let (pw, ph) = match opts.page_size.as_str() {
        "a4_landscape" => (841.89f32, 595.28f32),
        "f4" => (595.28f32, 935.43f32),
        _ => (595.28f32, 841.89f32),
    };
    let margin = opts.margin_mm.clamp(8.0, 40.0) * MM_TO_PT;
    let content_w = (pw - 2.0 * margin).max(100.0);

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();

    let f_reg = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding" });
    let f_bold = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica-Bold", "Encoding" => "WinAnsiEncoding" });
    let f_ital = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica-Oblique", "Encoding" => "WinAnsiEncoding" });
    let f_bi = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica-BoldOblique", "Encoding" => "WinAnsiEncoding" });

    let mut kids: Vec<Object> = Vec::new();
    let mut ops: Vec<Operation> = Vec::new();
    let mut page_images: Vec<(String, lopdf::ObjectId)> = Vec::new();
    let mut y = ph - margin;

    let flush_page = |doc: &mut Document,
                      kids: &mut Vec<Object>,
                      ops: &mut Vec<Operation>,
                      page_images: &mut Vec<(String, lopdf::ObjectId)>|
     -> Result<(), String> {
        if ops.is_empty() {
            return Ok(());
        }
        let content = Content { operations: std::mem::take(ops) };
        let content_id = doc.add_object(Stream::new(
            dictionary! {},
            content.encode().map_err(|e| format!("PDF encode error: {e}"))?,
        ));
        let mut xobjects = lopdf::Dictionary::new();
        for (name, id) in std::mem::take(page_images) {
            xobjects.set(name, id);
        }
        let mut resources = dictionary! {
            "Font" => dictionary! { "F1" => f_reg, "F2" => f_bold, "F3" => f_ital, "F4" => f_bi },
        };
        if !xobjects.is_empty() {
            resources.set("XObject", xobjects);
        }
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), pw.into(), ph.into()],
            "Contents" => content_id,
            "Resources" => resources,
        });
        kids.push(page_id.into());
        Ok(())
    };

    for block in blocks {
        match block {
            Block::PageBreak => {
                flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
                y = ph - margin;
            }
            Block::Paragraph {
                runs,
                heading,
                bullet,
                align,
                indent_left_pt,
                space_before_pt,
                space_after_pt,
                bottom_border,
                has_right_tab,
            } => {
                let first_run = runs.first();
                let default_size = match heading {
                    1 => 16.0f32,
                    2 => 13.0f32,
                    3 => 11.5f32,
                    _ => 10.5f32,
                };
                let size = first_run.and_then(|r| r.size_pt).unwrap_or(default_size);
                let bold = heading > 0 || runs.iter().any(|r| r.bold);
                let italic = !bold && runs.iter().any(|r| r.italic);
                let sb = space_before_pt.unwrap_or(match heading {
                    1 => 10.0,
                    2 => 8.0,
                    3 => 6.0,
                    _ => 0.0,
                });
                let sa = space_after_pt.unwrap_or(if bottom_border { 6.0 } else { 4.5 });
                let leading = size * 1.4;
                let indent = indent_left_pt.min(content_w * 0.4) + if bullet { 14.0 } else { 0.0 };

                if !ops.is_empty() {
                    y -= sb;
                }

                // Check for right-tabbed 2-part line (e.g., Company Left  <tab>  Date Right)
                let split_idx = runs.iter().position(|r| r.tab_before);
                if let (true, Some(si)) = (has_right_tab, split_idx) {
                    let left_txt: String = runs[..si].iter().map(|r| r.text.as_str()).collect();
                    let right_txt: String = runs[si..].iter().map(|r| r.text.as_str()).collect();
                    let lb = runs[..si].iter().any(|r| r.bold);
                    let li = runs[..si].iter().any(|r| r.italic);
                    let rb = runs[si..].iter().any(|r| r.bold);
                    let ri = runs[si..].iter().any(|r| r.italic);
                    let r_size = runs[si].size_pt.unwrap_or(size);
                    if y - leading < margin {
                        flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
                        y = ph - margin;
                    }
                    y -= leading;
                    // Draw left text
                    ops.push(Operation::new("BT", vec![]));
                    ops.push(Operation::new("Tf", vec![Object::Name(font_key(lb, li).to_vec()), size.into()]));
                    ops.push(Operation::new("Td", vec![(margin + indent).into(), y.into()]));
                    ops.push(Operation::new("Tj", vec![Object::string_literal(to_winansi(left_txt.trim()))]));
                    ops.push(Operation::new("ET", vec![]));
                    // Draw right text flush to right margin
                    let rw = text_width(right_txt.trim(), r_size);
                    let rx = (pw - margin - rw).max(margin + indent + 20.0);
                    ops.push(Operation::new("BT", vec![]));
                    ops.push(Operation::new("Tf", vec![Object::Name(font_key(rb, ri).to_vec()), r_size.into()]));
                    ops.push(Operation::new("Td", vec![rx.into(), y.into()]));
                    ops.push(Operation::new("Tj", vec![Object::string_literal(to_winansi(right_txt.trim()))]));
                    ops.push(Operation::new("ET", vec![]));
                } else {
                    let joined: String = runs
                        .iter()
                        .map(|r| if r.tab_before { format!("    {}", r.text) } else { r.text.clone() })
                        .collect();
                    let display = if bullet { format!("• {}", joined.trim()) } else { joined.trim().to_string() };
                    let fk = font_key(bold, italic);
                    let avail = (content_w - indent).max(60.0);
                    let lines = wrap_line(&display, size, avail);
                    for line in lines {
                        if y - leading < margin {
                            flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
                            y = ph - margin;
                        }
                        y -= leading;
                        let lw = text_width(&line, size);
                        let x = match align.as_str() {
                            "center" => margin + ((content_w - lw) / 2.0).max(0.0),
                            "right" => (pw - margin - lw).max(margin),
                            _ => margin + indent,
                        };
                        ops.push(Operation::new("BT", vec![]));
                        ops.push(Operation::new("Tf", vec![Object::Name(fk.to_vec()), size.into()]));
                        ops.push(Operation::new("Td", vec![x.into(), y.into()]));
                        ops.push(Operation::new("Tj", vec![Object::string_literal(to_winansi(&line))]));
                        ops.push(Operation::new("ET", vec![]));
                    }
                }

                if bottom_border {
                    let line_y = y - 3.5;
                    ops.push(Operation::new("q", vec![]));
                    ops.push(Operation::new("RG", vec![0.18.into(), 0.22.into(), 0.28.into()]));
                    ops.push(Operation::new("w", vec![0.75.into()]));
                    ops.push(Operation::new("m", vec![margin.into(), line_y.into()]));
                    ops.push(Operation::new("l", vec![(pw - margin).into(), line_y.into()]));
                    ops.push(Operation::new("S", vec![]));
                    ops.push(Operation::new("Q", vec![]));
                    y = line_y - 2.0;
                }
                y -= sa;
            }
            Block::Table(rows) => {
                let cols = rows.iter().map(|r| r.len()).max().unwrap_or(1).max(1);
                let col_w = content_w / cols as f32;
                let size = 9.5f32;
                let leading = size * 1.38;
                y -= 4.0;
                for (ri, row) in rows.iter().enumerate() {
                    let wrapped: Vec<Vec<String>> = (0..cols)
                        .map(|ci| wrap_line(row.get(ci).map(|s| s.as_str()).unwrap_or(""), size, (col_w - 8.0).max(24.0)))
                        .collect();
                    let max_lines = wrapped.iter().map(|l| l.len()).max().unwrap_or(1).max(1);
                    let row_h = max_lines as f32 * leading + 8.0;
                    if y - row_h < margin {
                        flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
                        y = ph - margin;
                    }
                    // Header row background shading
                    if ri == 0 {
                        ops.push(Operation::new("q", vec![]));
                        ops.push(Operation::new("rg", vec![0.95.into(), 0.96.into(), 0.98.into()]));
                        ops.push(Operation::new("re", vec![margin.into(), (y - row_h).into(), content_w.into(), row_h.into()]));
                        ops.push(Operation::new("f", vec![]));
                        ops.push(Operation::new("Q", vec![]));
                    }
                    let font = if ri == 0 { b"F2".to_vec() } else { b"F1".to_vec() };
                    for (ci, lines) in wrapped.iter().enumerate() {
                        let x = margin + ci as f32 * col_w + 4.0;
                        for (li, line) in lines.iter().enumerate() {
                            let ly = y - 4.0 - (li as f32 + 1.0) * leading + 2.0;
                            ops.push(Operation::new("BT", vec![]));
                            ops.push(Operation::new("Tf", vec![Object::Name(font.clone()), size.into()]));
                            ops.push(Operation::new("Td", vec![x.into(), ly.into()]));
                            ops.push(Operation::new("Tj", vec![Object::string_literal(to_winansi(line))]));
                            ops.push(Operation::new("ET", vec![]));
                        }
                    }
                    // Row outer & column borders
                    ops.push(Operation::new("q", vec![]));
                    ops.push(Operation::new("RG", vec![0.78.into(), 0.81.into(), 0.85.into()]));
                    ops.push(Operation::new("w", vec![0.5.into()]));
                    ops.push(Operation::new("re", vec![margin.into(), (y - row_h).into(), content_w.into(), row_h.into()]));
                    for ci in 1..cols {
                        let vx = margin + ci as f32 * col_w;
                        ops.push(Operation::new("m", vec![vx.into(), y.into()]));
                        ops.push(Operation::new("l", vec![vx.into(), (y - row_h).into()]));
                    }
                    ops.push(Operation::new("S", vec![]));
                    ops.push(Operation::new("Q", vec![]));
                    y -= row_h;
                }
                y -= 6.0;
            }
            Block::Image(img_bytes) => {
                if let Ok(decoded) = image_ops::decode(&img_bytes) {
                    let resized = image_ops::limit_dimension(decoded, 1600);
                    let rgb = to_rgb_flat(&resized);
                    let (iw, ih) = rgb.dimensions();
                    if let Ok(jpeg) = encode_jpeg(&rgb, 82) {
                        let max_h = (ph - 2.0 * margin) * 0.6;
                        let scale = (content_w / iw as f32).min(max_h / ih as f32).min(0.75);
                        let dw = iw as f32 * scale;
                        let dh = ih as f32 * scale;
                        if y - dh < margin && !ops.is_empty() {
                            flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
                            y = ph - margin;
                        }
                        let img_id = doc.add_object(Stream::new(
                            dictionary! {
                                "Type" => "XObject", "Subtype" => "Image",
                                "Width" => iw as i64, "Height" => ih as i64,
                                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8, "Filter" => "DCTDecode",
                            },
                            jpeg,
                        ));
                        let name = format!("Im{}", page_images.len());
                        page_images.push((name.clone(), img_id));
                        let x = margin + (content_w - dw) / 2.0;
                        let iy = (y - dh).max(margin);
                        ops.push(Operation::new("q", vec![]));
                        ops.push(Operation::new("cm", vec![dw.into(), 0.into(), 0.into(), dh.into(), x.into(), iy.into()]));
                        ops.push(Operation::new("Do", vec![Object::Name(name.into_bytes())]));
                        ops.push(Operation::new("Q", vec![]));
                        y = iy - 8.0;
                    }
                }
            }
        }
    }

    flush_page(&mut doc, &mut kids, &mut ops, &mut page_images)?;
    if kids.is_empty() {
        return Err("Tidak ada halaman yang dihasilkan".into());
    }

    let count = kids.len() as i64;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }),
    );
    let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog_id);

    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| format!("Gagal menyimpan PDF: {e}"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_ops::test_util::synthetic_jpeg;

    #[test]
    fn build_rich_cv_docx_and_roundtrip_to_pdf() {
        let img = synthetic_jpeg(300, 200, 80);
        let input = DocxInput {
            pages: vec![
                DocxPage {
                    width_pt: 595.28,
                    height_pt: 841.89,
                    margin_left_pt: 48.0,
                    margin_right_pt: 48.0,
                    margin_top_pt: 42.0,
                    margin_bottom_pt: 42.0,
                    blocks: vec![],
                    paragraphs: vec![
                        DocxParagraph {
                            text: String::new(),
                            runs: vec![DocxRun { text: "MUKRIM".into(), bold: true, italic: false, size_pt: 16.0, font: "Arial".into(), color: String::new(), tab_before: false }],
                            heading: 0, bold: true, italic: false, align: "center".into(),
                            indent_left_pt: 0.0, space_before_pt: 0.0, space_after_pt: 4.0, line_spacing_pt: 0.0,
                            bottom_border: false, border_color: String::new(), tabs: vec![],
                        },
                        DocxParagraph {
                            text: String::new(),
                            runs: vec![DocxRun { text: "Bolabakka | mukrim0804@gmail.com".into(), bold: false, italic: false, size_pt: 10.0, font: "Arial".into(), color: String::new(), tab_before: false }],
                            heading: 0, bold: false, italic: false, align: "center".into(),
                            indent_left_pt: 0.0, space_before_pt: 0.0, space_after_pt: 8.0, line_spacing_pt: 0.0,
                            bottom_border: true, border_color: "1E293B".into(), tabs: vec![],
                        },
                        DocxParagraph {
                            text: String::new(),
                            runs: vec![
                                DocxRun { text: "CV Afila Media Karya".into(), bold: true, italic: false, size_pt: 10.0, font: "Arial".into(), color: String::new(), tab_before: false },
                                DocxRun { text: "Juni 2025 - Oktober 2025".into(), bold: true, italic: false, size_pt: 10.0, font: "Arial".into(), color: String::new(), tab_before: true },
                            ],
                            heading: 0, bold: true, italic: false, align: "left".into(),
                            indent_left_pt: 0.0, space_before_pt: 6.0, space_after_pt: 2.0, line_spacing_pt: 0.0,
                            bottom_border: false, border_color: String::new(),
                            tabs: vec![DocxTabStop { align: "right".into(), pos_pt: 499.0 }],
                        },
                        DocxParagraph {
                            text: String::new(),
                            runs: vec![DocxRun { text: "Fullstack Developer".into(), bold: false, italic: true, size_pt: 10.0, font: "Arial".into(), color: String::new(), tab_before: false }],
                            heading: 0, bold: false, italic: true, align: "left".into(),
                            indent_left_pt: 0.0, space_before_pt: 0.0, space_after_pt: 2.0, line_spacing_pt: 0.0,
                            bottom_border: false, border_color: String::new(), tabs: vec![],
                        },
                        DocxParagraph {
                            text: String::new(),
                            runs: vec![DocxRun { text: "Mengembangkan antarmuka website & <API>.".into(), bold: false, italic: false, size_pt: 10.0, font: "Arial".into(), color: String::new(), tab_before: false }],
                            heading: 0, bold: false, italic: false, align: "left".into(),
                            indent_left_pt: 20.0, space_before_pt: 0.0, space_after_pt: 6.0, line_spacing_pt: 0.0,
                            bottom_border: false, border_color: String::new(), tabs: vec![],
                        },
                    ],
                    image_index: None, image_width: None, image_height: None,
                },
                DocxPage {
                    width_pt: 595.28, height_pt: 841.89,
                    margin_left_pt: 48.0, margin_right_pt: 48.0, margin_top_pt: 42.0, margin_bottom_pt: 42.0,
                    blocks: vec![],
                    paragraphs: vec![], image_index: Some(0), image_width: Some(300), image_height: Some(200),
                },
            ],
        };

        let docx = build_docx(&input, &[img]).unwrap();
        let mut ar = ZipArchive::new(Cursor::new(&docx)).unwrap();
        let mut xml = String::new();
        ar.by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains(r#"<w:jc w:val="center"/>"#));
        assert!(xml.contains(r#"<w:pBdr><w:bottom"#));
        assert!(xml.contains(r#"<w:tab w:val="right""#));
        assert!(xml.contains("<w:i/>"));
        assert!(xml.contains(r#"<w:ind w:left="400"/>"#));
        assert!(xml.contains("&amp; &lt;API&gt;"));

        // Feed rich DOCX right back into docx_to_pdf
        let pdf = docx_to_pdf(&docx, &DocxToPdfOptions::default()).unwrap();
        assert!(pdf.starts_with(b"%PDF"));
        assert_eq!(Document::load_mem(&pdf).unwrap().get_pages().len(), 2);
    }

    #[test]
    fn docx_to_pdf_handles_tables_and_lists() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file("word/document.xml", opts).unwrap();
        zip.write_all(
            br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Laporan Uji</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Poin pertama</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nama</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Nilai</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>Mukrim</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>100</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body></w:document>"#,
        )
        .unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        let pdf = docx_to_pdf(&bytes, &DocxToPdfOptions::default()).unwrap();
        assert_eq!(Document::load_mem(&pdf).unwrap().get_pages().len(), 1);
    }

    #[test]
    fn build_docx_with_native_table_and_inline_figure() {
        let img = synthetic_jpeg(300, 180, 80);
        let input = DocxInput {
            pages: vec![DocxPage {
                width_pt: 595.28,
                height_pt: 841.89,
                margin_left_pt: 48.0,
                margin_right_pt: 48.0,
                margin_top_pt: 42.0,
                margin_bottom_pt: 42.0,
                paragraphs: vec![],
                blocks: vec![
                    DocxBlock::Table(DocxTable {
                        rows: vec![
                            vec![
                                DocxTableCell { text: "Fitur".into(), runs: vec![], align: "center".into(), is_header: true },
                                DocxTableCell { text: "Akurasi (%)".into(), runs: vec![], align: "center".into(), is_header: true },
                                DocxTableCell { text: "ME (%)".into(), runs: vec![], align: "center".into(), is_header: true },
                                DocxTableCell { text: "Runtime (detik)".into(), runs: vec![], align: "center".into(), is_header: true },
                            ],
                            vec![
                                DocxTableCell { text: "RGB".into(), runs: vec![], align: "left".into(), is_header: false },
                                DocxTableCell { text: "99.05".into(), runs: vec![], align: "center".into(), is_header: false },
                                DocxTableCell { text: "0.95".into(), runs: vec![], align: "center".into(), is_header: false },
                                DocxTableCell { text: "55".into(), runs: vec![], align: "center".into(), is_header: false },
                            ],
                        ],
                        col_widths_pt: vec![100.0, 90.0, 70.0, 100.0],
                        align: "center".into(),
                        has_vertical_borders: true,
                        space_before_pt: 4.0,
                        space_after_pt: 8.0,
                    }),
                    DocxBlock::Image { image_index: 0, width_pt: 300.0, height_pt: 180.0, align: "center".into() },
                ],
                image_index: None,
                image_width: None,
                image_height: None,
            }],
        };

        let docx = build_docx(&input, &[img]).unwrap();
        let mut ar = ZipArchive::new(Cursor::new(&docx)).unwrap();
        let mut xml = String::new();
        ar.by_name("word/document.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains("<w:tbl>"));
        assert!(xml.contains("<w:tblHeader/>"));
        assert!(xml.contains("Akurasi (%)"));
        assert!(xml.contains("99.05"));
        assert!(ar.by_name("word/media/page1.jpeg").is_ok());

        // Roundtrip back to PDF works cleanly too
        let pdf = docx_to_pdf(&docx, &DocxToPdfOptions::default()).unwrap();
        assert_eq!(Document::load_mem(&pdf).unwrap().get_pages().len(), 1);
    }

    #[test]
    fn invalid_docx_is_rejected() {
        assert!(docx_to_pdf(b"not a docx", &DocxToPdfOptions::default()).is_err());
    }
}
