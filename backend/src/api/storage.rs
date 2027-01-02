use crate::db::new_id;
use crate::error::AppError;
use crate::storage::local::{ChunkMeta, LocalDiskStorage, LocalTokenClaims};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::put,
    Router,
};
use futures_util::StreamExt;
use http_range_header::parse_range_header;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio_util::io::ReaderStream;

#[derive(Deserialize)]
struct PutQuery {
    chunk_index: Option<u32>,
    total_chunks: Option<u32>,
}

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
    Query(query): Query<PutQuery>,
    body: Body,
) -> Result<StatusCode, AppError> {
    let claims = local.verify_token(&token, "put")?;
    if query.chunk_index.is_some() || claims.upload_id.is_some() {
        return handle_chunk_put(&local, &claims, query, body).await;
    }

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

async fn handle_chunk_put(
    local: &LocalDiskStorage,
    claims: &LocalTokenClaims,
    query: PutQuery,
    body: Body,
) -> Result<StatusCode, AppError> {
    let chunk_index = query
        .chunk_index
        .ok_or_else(|| AppError::BadRequest("missing chunk_index".into()))?;
    let total_chunks_query = query
        .total_chunks
        .ok_or_else(|| AppError::BadRequest("missing total_chunks".into()))?;
    let upload_id = claims
        .upload_id
        .as_deref()
        .ok_or_else(|| AppError::BadRequest("token does not allow chunked upload".into()))?;
    let chunk_size = claims
        .chunk_size
        .ok_or_else(|| AppError::BadRequest("missing chunk_size in token".into()))?;
    let total_chunks = claims
        .total_chunks
        .ok_or_else(|| AppError::BadRequest("missing total_chunks in token".into()))?;
    let size_bytes = claims
        .max_bytes
        .ok_or_else(|| AppError::BadRequest("missing max_bytes in token".into()))?;

    if size_bytes == 0 || chunk_size == 0 || total_chunks == 0 {
        return Err(AppError::BadRequest("invalid chunked upload parameters".into()));
    }
    if total_chunks_query != total_chunks {
        return Err(AppError::BadRequest("total_chunks mismatch".into()));
    }
    if size_bytes.div_ceil(chunk_size) != u64::from(total_chunks) {
        return Err(AppError::BadRequest("chunk geometry mismatch".into()));
    }
    if chunk_index >= total_chunks {
        return Err(AppError::BadRequest("chunk_index out of range".into()));
    }

    let offset = u64::from(chunk_index)
        .checked_mul(chunk_size)
        .ok_or_else(|| AppError::BadRequest("chunk offset overflow".into()))?;
    if offset >= size_bytes {
        return Err(AppError::BadRequest("chunk_index out of range".into()));
    }
    let expected_len = if chunk_index + 1 == total_chunks {
        size_bytes - offset
    } else {
        chunk_size
    };

    let part_path = local.part_path(&claims.key, upload_id)?;
    let meta_path = local.meta_path(&claims.key, upload_id)?;
    if let Some(parent) = part_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| AppError::Internal(format!("mkdir: {e}")))?;
    }

    let mut meta = match tokio::fs::read(&meta_path).await {
        Ok(bytes) => match serde_json::from_slice::<ChunkMeta>(&bytes) {
            Ok(m)
                if m.size_bytes == size_bytes
                    && m.chunk_size == chunk_size
                    && m.total_chunks == total_chunks =>
            {
                m
            }
            _ => {
                let _ = tokio::fs::remove_file(&part_path).await;
                let _ = tokio::fs::remove_file(&meta_path).await;
                ChunkMeta {
                    size_bytes,
                    chunk_size,
                    total_chunks,
                    completed: Vec::new(),
                }
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ChunkMeta {
            size_bytes,
            chunk_size,
            total_chunks,
            completed: Vec::new(),
        },
        Err(e) => return Err(AppError::Internal(format!("read chunk meta: {e}"))),
    };

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&part_path)
        .await
        .map_err(|e| AppError::Internal(format!("open part file: {e}")))?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| AppError::Internal(format!("seek part file: {e}")))?;

    let mut written: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| AppError::BadRequest(format!("read body: {e}")))?;
        written = written
            .checked_add(data.len() as u64)
            .ok_or_else(|| AppError::PayloadTooLarge("chunk size exceeds expected length".into()))?;
        if written > expected_len {
            return Err(AppError::PayloadTooLarge(
                "chunk size exceeds expected length".into(),
            ));
        }
        file.write_all(&data)
            .await
            .map_err(|e| AppError::Internal(format!("write part file: {e}")))?;
    }
    if written != expected_len {
        return Err(AppError::BadRequest("chunk size mismatch".into()));
    }
    file.flush()
        .await
        .map_err(|e| AppError::Internal(format!("flush part file: {e}")))?;
    drop(file);

    if !meta.completed.contains(&chunk_index) {
        meta.completed.push(chunk_index);
        meta.completed.sort_unstable();
    }
    let meta_json = serde_json::to_vec(&meta)
        .map_err(|e| AppError::Internal(format!("serialize chunk meta: {e}")))?;
    let meta_name = meta_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::Internal("invalid meta path".into()))?;
    let meta_tmp = meta_path.with_file_name(format!("{meta_name}.{}.tmp", new_id()));
    let mut meta_guard = TempUploadGuard::new(meta_tmp.clone());
    tokio::fs::write(&meta_tmp, meta_json)
        .await
        .map_err(|e| AppError::Internal(format!("write chunk meta: {e}")))?;
    tokio::fs::rename(&meta_tmp, &meta_path)
        .await
        .map_err(|e| AppError::Internal(format!("rename chunk meta: {e}")))?;
    meta_guard.disarm();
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
