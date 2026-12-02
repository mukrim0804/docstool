//! In-memory ZIP builder (stored, no recompression: images/PDFs are already compressed).

use std::collections::HashSet;
use std::io::{Cursor, Write};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn unique_name(name: &str, used: &mut HashSet<String>) -> String {
    let clean: String = name
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let clean = if clean.trim().is_empty() { "file".to_string() } else { clean };
    if used.insert(clean.clone()) {
        return clean;
    }
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean[..i].to_string(), clean[i..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    let mut n = 2;
    loop {
        let candidate = format!("{stem} ({n}){ext}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

pub fn build_zip(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let mut used = HashSet::new();
    for (name, data) in entries {
        let name = unique_name(name, &mut used);
        zip.start_file(name, opts).map_err(|e| format!("ZIP error: {e}"))?;
        zip.write_all(data).map_err(|e| format!("ZIP error: {e}"))?;
    }
    let cursor = zip.finish().map_err(|e| format!("ZIP error: {e}"))?;
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn roundtrip_and_duplicate_names() {
        let entries = vec![
            ("a.jpg".to_string(), vec![1u8, 2, 3]),
            ("a.jpg".to_string(), vec![4u8, 5]),
            ("dir/b.pdf".to_string(), b"hello".to_vec()),
        ];
        let bytes = build_zip(&entries).unwrap();
        let mut ar = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(ar.len(), 3);
        let names: Vec<String> = (0..ar.len()).map(|i| ar.by_index(i).unwrap().name().unwrap().to_string()).collect();
        assert_eq!(names, vec!["a.jpg", "a (2).jpg", "dir_b.pdf"]);
        let mut s = String::new();
        ar.by_name("dir_b.pdf").unwrap().read_to_string(&mut s).unwrap();
        assert_eq!(s, "hello");
    }
}
