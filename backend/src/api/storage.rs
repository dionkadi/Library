use crate::db::new_id;
use crate::error::AppError;
use crate::storage::local::LocalDiskStorage;
use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::put,
    Router,
};
use futures_util::StreamExt;
use http_range_header::parse_range_header;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio_util::io::ReaderStream;

/// RAII cleanup guard: removes an in-flight `.uploading` temp file unless disarmed
/// after a successful atomic rename.
struct TempUploadGuard {
    path: Option<PathBuf>,
}

impl TempUploadGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempUploadGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn local_storage_router(local: Arc<LocalDiskStorage>) -> Router {
    Router::new()
        .route("/api/storage/direct/{token}", put(handle_put).get(handle_get))
        .with_state(local)
}

async fn handle_put(
    State(local): State<Arc<LocalDiskStorage>>,
    Path(token): Path<String>,
    body: Body,
) -> Result<StatusCode, AppError> {
    let claims = local.verify_token(&token, "put")?;
    let path = local.object_path(&claims.key)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| AppError::Internal(format!("mkdir: {e}")))?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::Internal("invalid storage path".into()))?;
    let tmp_path = path.with_file_name(format!("{file_name}.{}.uploading", new_id()));
    let mut guard = TempUploadGuard::new(tmp_path.clone());
    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| AppError::Internal(format!("create file: {e}")))?;

    let mut written: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| AppError::BadRequest(format!("read body: {e}")))?;
        written += data.len() as u64;
        if let Some(max) = claims.max_bytes {
            if written > max {
                return Err(AppError::PayloadTooLarge("uploaded size exceeds declared limit".into()));
            }
        }
        file.write_all(&data)
            .await
            .map_err(|e| AppError::Internal(format!("write file: {e}")))?;
    }
    file.flush()
        .await
        .map_err(|e| AppError::Internal(format!("flush: {e}")))?;
    drop(file);
    tokio::fs::rename(&tmp_path, &path)
        .await
        .map_err(|e| AppError::Internal(format!("rename: {e}")))?;
    guard.disarm();
    Ok(StatusCode::OK)
}

async fn handle_get(
    State(local): State<Arc<LocalDiskStorage>>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let claims = local.verify_token(&token, "get")?;
    let path = local.object_path(&claims.key)?;
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| AppError::NotFound("object not found".into()))?;
    let file_len = file
        .metadata()
        .await
        .map_err(|e| AppError::Internal(format!("metadata: {e}")))?
        .len();

    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let parsed = parse_range_header(range_val)
            .map_err(|_| AppError::BadRequest("invalid Range header".into()))?;
        let ranges = parsed
            .validate(file_len)
            .map_err(|_| AppError::BadRequest("range not satisfiable".into()))?;
        let r = &ranges[0];
        let start = *r.start();
        let end = *r.end();
        let len = end - start + 1;
        file.seek(SeekFrom::Start(start))
            .await
            .map_err(|e| AppError::Internal(format!("seek: {e}")))?;
        let body = Body::from_stream(ReaderStream::with_capacity(file.take(len), 64 * 1024));

        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_len}")),
                (header::CONTENT_LENGTH, len.to_string()),
            ],
            body,
        )
            .into_response());
    }

    let body = Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024));
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_LENGTH, file_len.to_string()),
        ],
        body,
    )
        .into_response())
}
