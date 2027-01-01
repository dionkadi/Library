use super::ParsedBook;
use crate::error::AppError;
use lopdf::{Document, Object};
use std::path::Path;

fn extract_info_string(doc: &Document, key: &[u8]) -> Option<String> {
    let info_id = doc.trailer.get(b"Info").ok()?.as_reference().ok()?;
    let info_dict = doc.get_object(info_id).ok()?.as_dict().ok()?;
    match info_dict.get(key).ok()? {
        Object::String(bytes, _) => {
            let s = String::from_utf8_lossy(bytes).trim().to_string();
            if s.is_empty() { None } else { Some(s) }
        }
        _ => None,
    }
}

pub fn parse_pdf(path: &Path, fallback_title: &str) -> Result<ParsedBook, AppError> {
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
