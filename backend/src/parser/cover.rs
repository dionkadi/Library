use crate::error::AppError;
use image::{imageops::FilterType, ImageFormat, ImageReader};
use std::io::Cursor;

const MAX_DIMENSION: u32 = 6000;
const TARGET_WIDTH: u32 = 400;

pub fn scale_cover_to_webp(raw_bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let reader = ImageReader::new(Cursor::new(raw_bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("guess image format: {e}")))?;

    let (w, h) = reader
        .into_dimensions()
        .map_err(|e| AppError::BadRequest(format!("read image dimensions: {e}")))?;
    if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
        return Err(AppError::BadRequest(format!(
            "cover image dimensions {w}x{h} exceed safety limit {MAX_DIMENSION}x{MAX_DIMENSION}"
        )));
    }

    let img = ImageReader::new(Cursor::new(raw_bytes))
        .with_guessed_format()
        .map_err(|e| AppError::BadRequest(format!("re-open image: {e}")))?
        .decode()
        .map_err(|e| AppError::BadRequest(format!("decode cover image: {e}")))?;

    let resized = if w > TARGET_WIDTH {
        let target_h = ((h as f64) * (TARGET_WIDTH as f64 / w as f64)).round().max(1.0) as u32;
        img.resize_exact(TARGET_WIDTH, target_h, FilterType::Triangle)
    } else {
        img
    };

    let mut out = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
        .map_err(|e| AppError::Internal(format!("encode webp: {e}")))?;
    Ok(out)
}
