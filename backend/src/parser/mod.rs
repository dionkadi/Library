pub mod cover;
pub mod epub;
pub mod pdf;

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TocNode {
    pub label: String,
    pub href: String,
}

#[derive(Debug, Clone)]
pub struct ParsedBook {
    pub title: String,
    pub authors: Vec<String>,
    pub publisher: Option<String>,
    pub isbn: Option<String>,
    pub language: Option<String>,
    pub description: Option<String>,
    pub published_at: Option<String>,
    pub page_count: Option<i64>,
    pub toc: Vec<TocNode>,
    pub cover_webp: Option<Vec<u8>>,
}

pub fn parse_book_file(path: &Path, format: &str, fallback_title: &str) -> Result<ParsedBook, AppError> {
    match format {
        "epub" => epub::parse_epub(path, fallback_title),
        "pdf" => pdf::parse_pdf(path, fallback_title),
        other => Err(AppError::BadRequest(format!("unsupported format: {other}"))),
    }
}
