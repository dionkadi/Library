use super::ParsedBook;
use crate::error::AppError;
use lopdf::{Document, Object};
use std::path::Path;

/// Hard cap on the size of a PDF loaded into RAM by `lopdf::Document::load`.
///
/// The target host is a 1 vCPU / 2 GB VPS; a multi-hundred-MB PDF would OOM the
/// process. Larger PDFs degrade to a metadata-only fallback (filename title)
/// instead of failing the parse job.
pub const MAX_PDF_LOAD_BYTES: u64 = 40 * 1024 * 1024;

/// Decode a PDF text string into UTF-8.
///
/// Handles UTF-16BE BOM (`FE FF`, the form PDF producers use for CJK metadata),
/// UTF-16LE BOM (`FF FE`), UTF-8 BOM, plain UTF-8, and falls back to Latin-1
/// (PDFDocEncoding approximation) for arbitrary binary strings. Returns `None`
/// when the decoded value is empty/whitespace only.
pub fn decode_pdf_string(raw: &[u8]) -> Option<String> {
    let decoded = if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else if let Some(rest) = raw.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else if let Some(rest) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        String::from_utf8_lossy(rest).into_owned()
    } else if let Ok(s) = std::str::from_utf8(raw) {
        s.to_string()
    } else {
        raw.iter().map(|&b| b as char).collect()
    };

    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_info_string(doc: &Document, key: &[u8]) -> Option<String> {
    let info_id = doc.trailer.get(b"Info").ok()?.as_reference().ok()?;
    let info_dict = doc.get_object(info_id).ok()?.as_dict().ok()?;
    match info_dict.get(key).ok()? {
        Object::String(bytes, _) => decode_pdf_string(bytes),
        _ => None,
    }
}

fn fallback_book(fallback_title: &str) -> ParsedBook {
    ParsedBook {
        title: fallback_title.to_string(),
        authors: vec![],
        publisher: None,
        isbn: None,
        language: None,
        description: None,
        published_at: None,
        page_count: None,
        toc: vec![],
        cover_webp: None,
    }
}

pub fn parse_pdf(path: &Path, fallback_title: &str) -> Result<ParsedBook, AppError> {
    // Guard against loading huge PDFs into RAM before calling lopdf.
    let size = std::fs::metadata(path)
        .map_err(|e| AppError::Internal(format!("stat pdf file: {e}")))?
        .len();
    if size > MAX_PDF_LOAD_BYTES {
        tracing::warn!(
            size_bytes = size,
            cap_bytes = MAX_PDF_LOAD_BYTES,
            "skipping PDF metadata extraction: file exceeds in-memory load cap"
        );
        return Ok(fallback_book(fallback_title));
    }

    let doc = Document::load(path)
        .map_err(|e| AppError::BadRequest(format!("corrupt pdf file: {e}")))?;

    let title = extract_info_string(&doc, b"Title").unwrap_or_else(|| fallback_title.to_string());
    let authors = extract_info_string(&doc, b"Author")
        .map(|a| vec![a])
        .unwrap_or_default();
    let page_count = Some(doc.get_pages().len() as i64);

    Ok(ParsedBook {
        title,
        authors,
        publisher: extract_info_string(&doc, b"Producer"),
        isbn: None,
        language: None,
        description: extract_info_string(&doc, b"Subject"),
        published_at: None,
        page_count,
        toc: vec![],
        cover_webp: None, // PDF covers are offloaded to client PDF.js WebP rendering
    })
}

#[cfg(test)]
mod tests {
    use super::{decode_pdf_string, MAX_PDF_LOAD_BYTES};

    #[test]
    fn decodes_utf16be_chinese_pdf_metadata() {
        let raw = [0xFE, 0xFF, 0x4E, 0x09, 0x4F, 0x53];
        assert_eq!(decode_pdf_string(&raw).as_deref(), Some("三体"));
    }

    #[test]
    fn decodes_utf8_and_ascii_pdf_metadata() {
        assert_eq!(decode_pdf_string("三体".as_bytes()).as_deref(), Some("三体"));
        assert_eq!(decode_pdf_string(b"  Plain ASCII Title  ").as_deref(), Some("Plain ASCII Title"));
        assert_eq!(decode_pdf_string(&[0xEF, 0xBB, 0xBF, b'B', b'o', b'o', b'k']).as_deref(), Some("Book"));
        assert_eq!(decode_pdf_string(b"   "), None);
    }

    #[test]
    fn decodes_utf16le_surrogate_pairs_and_latin1_fallback() {
        // UTF-16LE BOM + "三体"
        let le = [0xFF, 0xFE, 0x09, 0x4E, 0x53, 0x4F];
        assert_eq!(decode_pdf_string(&le).as_deref(), Some("三体"));
        // UTF-16BE surrogate pair for U+1F600 (grinning face)
        let emoji = [0xFE, 0xFF, 0xD8, 0x3D, 0xDE, 0x00];
        assert_eq!(decode_pdf_string(&emoji).as_deref(), Some("😀"));
        // Invalid UTF-8 falls back to Latin-1
        assert_eq!(decode_pdf_string(&[0xE9, 0x74, 0xE9]).as_deref(), Some("été"));
    }

    #[test]
    fn oversized_pdf_degrades_to_fallback_without_loading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.pdf");
        // Sparse file larger than the cap: cheap to create, proves stat guard triggers.
        let f = std::fs::File::create(&path).unwrap();
        f.set_len(MAX_PDF_LOAD_BYTES + 1).unwrap();
        f.sync_all().unwrap();
        let parsed = super::parse_pdf(&path, "Fallback Title").unwrap();
        assert_eq!(parsed.title, "Fallback Title");
        assert!(parsed.authors.is_empty());
        assert!(parsed.page_count.is_none());
    }
}
