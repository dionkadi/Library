use super::cover::scale_cover_to_webp;
use super::{ParsedBook, TocNode};
use crate::error::AppError;
use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

const MAX_XML_BYTES: u64 = 4 * 1024 * 1024;
const MAX_COVER_BYTES: u64 = 15 * 1024 * 1024;

fn read_zip_entry_limited(archive: &mut ZipArchive<File>, name: &str, max_bytes: u64) -> Option<Vec<u8>> {
    let entry = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    entry.take(max_bytes).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn resolve_relative(opf_path: &str, href: &str) -> String {
    match opf_path.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{href}"),
        None => href.to_string(),
    }
}

fn find_opf_path(container_xml: &[u8]) -> Option<String> {
    let mut reader = Reader::from_reader(container_xml);
    let mut buf = Vec::new();
    while let Ok(ev) = reader.read_event_into(&mut buf) {
        match ev {
            Event::Empty(e) | Event::Start(e) if e.local_name().as_ref() == b"rootfile" => {
                for attr in e.attributes().flatten() {
                    if attr.key.as_ref() == b"full-path" {
                        return String::from_utf8(attr.value.into_owned()).ok();
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

pub fn parse_epub(path: &Path, fallback_title: &str) -> Result<ParsedBook, AppError> {
    let file = File::open(path).map_err(|e| AppError::BadRequest(format!("open epub: {e}")))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| AppError::BadRequest(format!("corrupt epub zip archive: {e}")))?;

    let mut result = ParsedBook {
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
    };

    let Some(container_bytes) = read_zip_entry_limited(&mut archive, "META-INF/container.xml", MAX_XML_BYTES) else {
        tracing::warn!("epub missing container.xml, degrading gracefully");
        return Ok(result);
    };
    let Some(opf_path) = find_opf_path(&container_bytes) else {
        tracing::warn!("epub missing rootfile in container.xml, degrading gracefully");
        return Ok(result);
    };
    let Some(opf_bytes) = read_zip_entry_limited(&mut archive, &opf_path, MAX_XML_BYTES) else {
        tracing::warn!(opf = %opf_path, "epub opf missing, degrading gracefully");
        return Ok(result);
    };

    let mut reader = Reader::from_reader(opf_bytes.as_slice());
    let mut buf = Vec::new();
    let mut current_tag: Option<String> = None;
    let mut manifest: HashMap<String, String> = HashMap::new();
    let mut cover_id: Option<String> = None;
    let mut cover_href: Option<String> = None;
    let mut ncx_href: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                current_tag = Some(local);
            }
            Ok(Event::Empty(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if local == "meta" {
                    let (mut name, mut content) = (None, None);
                    for a in e.attributes().flatten() {
                        match a.key.as_ref() {
                            b"name" => name = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"content" => content = Some(String::from_utf8_lossy(&a.value).to_string()),
                            _ => {}
                        }
                    }
                    if name.as_deref() == Some("cover") {
                        cover_id = content;
                    }
                } else if local == "item" {
                    let (mut id, mut href, mut props, mut media) = (None, None, None, None);
                    for a in e.attributes().flatten() {
                        match a.key.as_ref() {
                            b"id" => id = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"href" => href = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"properties" => props = Some(String::from_utf8_lossy(&a.value).to_string()),
                            b"media-type" => media = Some(String::from_utf8_lossy(&a.value).to_string()),
                            _ => {}
                        }
                    }
                    if let (Some(i), Some(h)) = (id, href) {
                        if props.as_deref().unwrap_or("").split_whitespace().any(|p| p == "cover-image") {
                            cover_href = Some(h.clone());
                        }
                        if media.as_deref() == Some("application/x-dtbncx+xml") {
                            ncx_href = Some(h.clone());
                        }
                        manifest.insert(i, h);
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if let (Some(tag), Ok(text)) = (current_tag.as_deref(), t.unescape()) {
                    let val = text.trim();
                    if !val.is_empty() {
                        match tag {
                            "title" if result.title == fallback_title => result.title = val.to_string(),
                            "creator" => result.authors.push(val.to_string()),
                            "publisher" => result.publisher = Some(val.to_string()),
                            "identifier" if result.isbn.is_none() => result.isbn = Some(val.to_string()),
                            "language" => result.language = Some(val.to_string()),
                            "description" => result.description = Some(val.to_string()),
                            "date" => result.published_at = Some(val.to_string()),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(_)) => current_tag = None,
            Ok(Event::Eof) => break,
            Err(e) => {
                tracing::warn!(error = %e, "malformed opf xml, using partial metadata");
                break;
            }
            _ => {}
        }
        buf.clear();
    }

    if let Some(href) = cover_href.or_else(|| cover_id.and_then(|id| manifest.get(&id).cloned())) {
        let full_path = resolve_relative(&opf_path, &href);
        if let Some(raw) = read_zip_entry_limited(&mut archive, &full_path, MAX_COVER_BYTES) {
            match scale_cover_to_webp(&raw) {
                Ok(webp) => result.cover_webp = Some(webp),
                Err(e) => tracing::warn!(error = %e, "cover scaling skipped"),
            }
        }
    }

    if let Some(ncx) = ncx_href {
        let full_ncx = resolve_relative(&opf_path, &ncx);
        if let Some(ncx_bytes) = read_zip_entry_limited(&mut archive, &full_ncx, MAX_XML_BYTES) {
            result.toc = parse_ncx_toc(&ncx_bytes);
        }
    }

    Ok(result)
}

fn parse_ncx_toc(bytes: &[u8]) -> Vec<TocNode> {
    let mut reader = Reader::from_reader(bytes);
    let mut buf = Vec::new();
    let mut out = Vec::new();
    let mut in_text = false;
    let mut label = String::new();
    while let Ok(ev) = reader.read_event_into(&mut buf) {
        match ev {
            Event::Start(e) if e.local_name().as_ref() == b"text" => {
                in_text = true;
                label.clear();
            }
            Event::Text(t) if in_text => {
                if let Ok(s) = t.unescape() {
                    label.push_str(s.trim());
                }
            }
            Event::End(e) if e.local_name().as_ref() == b"text" => in_text = false,
            Event::Empty(e) if e.local_name().as_ref() == b"content" => {
                for a in e.attributes().flatten() {
                    if a.key.as_ref() == b"src" && !label.is_empty() {
                        out.push(TocNode {
                            label: label.clone(),
                            href: String::from_utf8_lossy(&a.value).to_string(),
                        });
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    out
}
