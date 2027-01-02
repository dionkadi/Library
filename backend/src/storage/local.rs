use super::{validate_key, ObjectMeta, PresignedUrl, Storage, StreamedObject};
use crate::db::{new_id, now_ms};
use crate::error::AppError;
use async_trait::async_trait;
use axum::body::Body;
use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use http_range_header::parse_range_header;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio_util::io::ReaderStream;

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_CHUNK_SIZE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalTokenClaims {
    pub op: String, // "put" | "get"
    pub key: String,
    pub max_bytes: Option<u64>,
    pub exp_ms: i64,
    #[serde(default)]
    pub upload_id: Option<String>,
    #[serde(default)]
    pub chunk_size: Option<u64>,
    #[serde(default)]
    pub total_chunks: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkMeta {
    pub size_bytes: u64,
    pub chunk_size: u64,
    pub total_chunks: u32,
    pub completed: Vec<u32>,
}

pub fn validate_upload_id(upload_id: &str) -> Result<(), AppError> {
    if upload_id.is_empty()
        || upload_id.contains('/')
        || upload_id.contains('\\')
        || upload_id.contains("..")
        || upload_id.contains('\0')
    {
        return Err(AppError::BadRequest("invalid upload_id".into()));
    }
    Ok(())
}

pub struct LocalDiskStorage {
    root_dir: PathBuf,
    public_base_url: Option<String>,
    hmac_secret: Vec<u8>,
    chunk_size_bytes: u64,
    meta_lock: tokio::sync::Mutex<()>,
}

impl LocalDiskStorage {
    pub fn new(root_dir: PathBuf, public_base_url: Option<String>, hmac_secret: String) -> Self {
        let public_base_url = public_base_url
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        Self {
            root_dir,
            public_base_url,
            hmac_secret: hmac_secret.into_bytes(),
            chunk_size_bytes: DEFAULT_CHUNK_SIZE_BYTES,
            meta_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn with_chunk_size(mut self, chunk_size_bytes: u64) -> Self {
        self.chunk_size_bytes = chunk_size_bytes.max(1);
        self
    }

    fn direct_url(&self, token: &str) -> String {
        match &self.public_base_url {
            Some(base) if !base.is_empty() => format!("{base}/api/storage/direct/{token}"),
            _ => format!("/api/storage/direct/{token}"),
        }
    }

    pub fn object_path(&self, key: &str) -> Result<PathBuf, AppError> {
        validate_key(key)?;
        Ok(self.root_dir.join(key))
    }

    pub fn part_path(&self, key: &str, upload_id: &str) -> Result<PathBuf, AppError> {
        validate_upload_id(upload_id)?;
        let base = self.object_path(key)?;
        let file_name = base
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::Internal("invalid storage path".into()))?;
        Ok(base.with_file_name(format!("{file_name}.{upload_id}.part")))
    }

    pub fn meta_path(&self, key: &str, upload_id: &str) -> Result<PathBuf, AppError> {
        validate_upload_id(upload_id)?;
        let base = self.object_path(key)?;
        let file_name = base
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::Internal("invalid storage path".into()))?;
        Ok(base.with_file_name(format!("{file_name}.{upload_id}.part.meta")))
    }

    pub async fn prepare_chunk_upload(
        &self,
        key: &str,
        upload_id: &str,
        size_bytes: u64,
        chunk_size: u64,
        total_chunks: u32,
    ) -> Result<PathBuf, AppError> {
        let part_path = self.part_path(key, upload_id)?;
        let meta_path = self.meta_path(key, upload_id)?;
        if let Some(parent) = part_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("mkdir: {e}")))?;
        }

        let _guard = self.meta_lock.lock().await;
        match tokio::fs::read(&meta_path).await {
            Ok(bytes) => {
                let matches = serde_json::from_slice::<ChunkMeta>(&bytes).is_ok_and(|m| {
                    m.size_bytes == size_bytes
                        && m.chunk_size == chunk_size
                        && m.total_chunks == total_chunks
                });
                if !matches {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    let _ = tokio::fs::remove_file(&meta_path).await;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(AppError::Internal(format!("read chunk meta: {e}"))),
        }
        Ok(part_path)
    }

    pub async fn record_completed_chunk(
        &self,
        key: &str,
        upload_id: &str,
        size_bytes: u64,
        chunk_size: u64,
        total_chunks: u32,
        chunk_index: u32,
    ) -> Result<(), AppError> {
        let meta_path = self.meta_path(key, upload_id)?;
        let _guard = self.meta_lock.lock().await;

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
                    return Err(AppError::Conflict(
                        "chunk upload metadata changed during upload".into(),
                    ));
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
        if let Err(e) = tokio::fs::write(&meta_tmp, meta_json).await {
            let _ = tokio::fs::remove_file(&meta_tmp).await;
            return Err(AppError::Internal(format!("write chunk meta: {e}")));
        }
        if let Err(e) = tokio::fs::rename(&meta_tmp, &meta_path).await {
            let _ = tokio::fs::remove_file(&meta_tmp).await;
            return Err(AppError::Internal(format!("rename chunk meta: {e}")));
        }
        Ok(())
    }

    fn sign_claims(&self, claims: &LocalTokenClaims) -> Result<String, AppError> {
        let payload = serde_json::to_vec(claims)
            .map_err(|e| AppError::Internal(format!("serialize token: {e}")))?;
        let payload_b64 = URL_SAFE_NO_PAD.encode(&payload);
        let mut mac = HmacSha256::new_from_slice(&self.hmac_secret)
            .map_err(|e| AppError::Internal(format!("hmac init: {e}")))?;
        mac.update(payload_b64.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        Ok(format!("{payload_b64}.{sig_b64}"))
    }

    pub fn verify_token(&self, token: &str, expected_op: &str) -> Result<LocalTokenClaims, AppError> {
        let (payload_b64, sig_b64) = token
            .split_once('.')
            .ok_or_else(|| AppError::Unauthorized("invalid storage token".into()))?;
        let sig = URL_SAFE_NO_PAD
            .decode(sig_b64)
            .map_err(|_| AppError::Unauthorized("invalid signature encoding".into()))?;
        let mut mac = HmacSha256::new_from_slice(&self.hmac_secret)
            .map_err(|e| AppError::Internal(format!("hmac init: {e}")))?;
        mac.update(payload_b64.as_bytes());
        mac.verify_slice(&sig)
            .map_err(|_| AppError::Unauthorized("storage token signature mismatch".into()))?;

        let payload = URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| AppError::Unauthorized("invalid payload encoding".into()))?;
        let claims: LocalTokenClaims = serde_json::from_slice(&payload)
            .map_err(|_| AppError::Unauthorized("invalid token payload".into()))?;

        if claims.op != expected_op || claims.exp_ms < now_ms() {
            return Err(AppError::Unauthorized("storage token expired or wrong op".into()));
        }
        validate_key(&claims.key)?;
        Ok(claims)
    }
}

#[async_trait]
impl Storage for LocalDiskStorage {
    async fn presign_put(
        &self,
        key: &str,
        _content_type: &str,
        size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let exp_ms = now_ms() + ttl.as_millis() as i64;
        let token = self.sign_claims(&LocalTokenClaims {
            op: "put".into(),
            key: key.to_string(),
            max_bytes: Some(size_bytes),
            exp_ms,
            upload_id: None,
            chunk_size: None,
            total_chunks: None,
        })?;
        Ok(PresignedUrl {
            url: self.direct_url(&token),
            expires_at_ms: exp_ms,
        })
    }

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        _download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let exp_ms = now_ms() + ttl.as_millis() as i64;
        let token = self.sign_claims(&LocalTokenClaims {
            op: "get".into(),
            key: key.to_string(),
            max_bytes: None,
            exp_ms,
            upload_id: None,
            chunk_size: None,
            total_chunks: None,
        })?;
        Ok(PresignedUrl {
            url: self.direct_url(&token),
            expires_at_ms: exp_ms,
        })
    }

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError> {
        let path = self.object_path(key)?;
        match tokio::fs::metadata(&path).await {
            Ok(m) => Ok(Some(ObjectMeta { size_bytes: m.len() })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(AppError::Internal(format!("stat failed: {e}"))),
        }
    }

    async fn put_bytes(&self, key: &str, data: Vec<u8>, _content_type: &str) -> Result<(), AppError> {
        let path = self.object_path(key)?;
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("mkdir failed: {e}")))?;
        }
        tokio::fs::write(&path, data)
            .await
            .map_err(|e| AppError::Internal(format!("write object failed: {e}")))?;
        Ok(())
    }

    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError> {
        let src = self.object_path(key)?;
        tokio::fs::copy(&src, dest)
            .await
            .map_err(|e| AppError::Internal(format!("copy object failed: {e}")))?;
        Ok(())
    }

    async fn open_stream(&self, key: &str, range: Option<&str>) -> Result<StreamedObject, AppError> {
        let path = self.object_path(key)?;
        let mut file = tokio::fs::File::open(&path)
            .await
            .map_err(|_| AppError::NotFound("object not found".into()))?;
        let file_len = file
            .metadata()
            .await
            .map_err(|e| AppError::Internal(format!("metadata: {e}")))?
            .len();

        if let Some(range_val) = range {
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
            return Ok(StreamedObject {
                body,
                status: StatusCode::PARTIAL_CONTENT,
                content_length: Some(len),
                content_range: Some(format!("bytes {start}-{end}/{file_len}")),
            });
        }

        let body = Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024));
        Ok(StreamedObject {
            body,
            status: StatusCode::OK,
            content_length: Some(file_len),
            content_range: None,
        })
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        let path = self.object_path(key)?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(AppError::Internal(format!("delete object failed: {e}"))),
        }
    }

    fn chunk_size_bytes(&self) -> Option<u64> {
        Some(self.chunk_size_bytes)
    }

    async fn presign_chunked_put(
        &self,
        key: &str,
        upload_id: &str,
        size_bytes: u64,
        chunk_size: u64,
        total_chunks: u32,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        validate_upload_id(upload_id)?;
        if size_bytes == 0 || chunk_size == 0 || total_chunks == 0 {
            return Err(AppError::BadRequest("invalid chunked upload parameters".into()));
        }
        if size_bytes.div_ceil(chunk_size) != u64::from(total_chunks) {
            return Err(AppError::BadRequest(
                "total_chunks does not match size_bytes and chunk_size".into(),
            ));
        }
        let exp_ms = now_ms() + ttl.as_millis() as i64;
        let token = self.sign_claims(&LocalTokenClaims {
            op: "put".into(),
            key: key.to_string(),
            max_bytes: Some(size_bytes),
            exp_ms,
            upload_id: Some(upload_id.to_string()),
            chunk_size: Some(chunk_size),
            total_chunks: Some(total_chunks),
        })?;
        Ok(PresignedUrl {
            url: self.direct_url(&token),
            expires_at_ms: exp_ms,
        })
    }

    async fn finalize_upload(
        &self,
        key: &str,
        upload_id: &str,
        expected_size: u64,
        expected_sha256: &str,
    ) -> Result<(), AppError> {
        let final_path = self.object_path(key)?;
        let part_path = self.part_path(key, upload_id)?;
        let meta_path = self.meta_path(key, upload_id)?;

        let meta_bytes = match tokio::fs::read(&meta_path).await {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Direct upload fallback
                let meta = self
                    .head(key)
                    .await?
                    .ok_or_else(|| AppError::BadRequest("book file not found in storage".into()))?;
                if meta.size_bytes != expected_size {
                    return Err(AppError::BadRequest("uploaded file size mismatch".into()));
                }
                return Ok(());
            }
            Err(e) => return Err(AppError::Internal(format!("read chunk meta: {e}"))),
        };

        let meta: ChunkMeta = serde_json::from_slice(&meta_bytes)
            .map_err(|_| AppError::BadRequest("invalid chunk metadata".into()))?;
        if meta.size_bytes != expected_size {
            return Err(AppError::BadRequest("uploaded file size mismatch".into()));
        }
        let completed: HashSet<u32> = meta.completed.iter().copied().collect();
        if meta.total_chunks == 0 || !(0..meta.total_chunks).all(|idx| completed.contains(&idx)) {
            return Err(AppError::BadRequest("incomplete chunked upload: missing chunks".into()));
        }

        let part_meta = tokio::fs::metadata(&part_path).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::BadRequest("book file not found in storage".into())
            } else {
                AppError::Internal(format!("stat part file: {e}"))
            }
        })?;
        if part_meta.len() != expected_size {
            return Err(AppError::BadRequest("uploaded file size mismatch".into()));
        }

        let part_for_hash = part_path.clone();
        let actual_sha256 = tokio::task::spawn_blocking(move || -> Result<String, AppError> {
            let mut file = std::fs::File::open(&part_for_hash)
                .map_err(|e| AppError::Internal(format!("open part file for hash: {e}")))?;
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = file
                    .read(&mut buf)
                    .map_err(|e| AppError::Internal(format!("read part file for hash: {e}")))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            Ok(hex::encode(hasher.finalize()))
        })
        .await
        .map_err(|e| AppError::Internal(format!("hash task join: {e}")))??;

        if actual_sha256 != expected_sha256.to_lowercase() {
            let _ = tokio::fs::remove_file(&part_path).await;
            let _ = tokio::fs::remove_file(&meta_path).await;
            return Err(AppError::BadRequest("uploaded file checksum mismatch".into()));
        }

        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|e| AppError::Internal(format!("rename finalized upload: {e}")))?;
        if let Err(e) = tokio::fs::remove_file(&meta_path).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(error = %e, path = %meta_path.display(), "failed to remove chunk meta");
            }
        }
        Ok(())
    }

    async fn cleanup_stale_chunks(&self, max_age_ms: i64) -> Result<usize, AppError> {
        let root = self.root_dir.clone();
        let cutoff = SystemTime::now()
            .checked_sub(Duration::from_millis(max_age_ms.max(0) as u64))
            .unwrap_or(SystemTime::UNIX_EPOCH);

        tokio::task::spawn_blocking(move || -> Result<usize, AppError> {
            if !root.exists() {
                return Ok(0);
            }
            let mut removed = 0usize;
            let mut stack = vec![root];
            while let Some(dir) = stack.pop() {
                let entries = match std::fs::read_dir(&dir) {
                    Ok(e) => e,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(AppError::Internal(format!("read_dir failed: {e}"))),
                };
                for entry in entries {
                    let entry =
                        entry.map_err(|e| AppError::Internal(format!("dir entry failed: {e}")))?;
                    let file_type = entry
                        .file_type()
                        .map_err(|e| AppError::Internal(format!("file_type failed: {e}")))?;
                    let path = entry.path();
                    if file_type.is_dir() {
                        stack.push(path);
                        continue;
                    }
                    if !file_type.is_file() {
                        continue;
                    }
                    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if !(name.ends_with(".part")
                        || name.ends_with(".part.meta")
                        || (name.contains(".part.meta.") && name.ends_with(".tmp")))
                    {
                        continue;
                    }
                    let modified = match entry.metadata().and_then(|m| m.modified()) {
                        Ok(t) => t,
                        Err(_) => continue,
                    };
                    if modified <= cutoff {
                        match std::fs::remove_file(&path) {
                            Ok(()) => removed += 1,
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                            Err(e) => {
                                tracing::warn!(error = %e, path = %path.display(), "failed to remove stale chunk file");
                            }
                        }
                    }
                }
            }
            Ok(removed)
        })
        .await
        .map_err(|e| AppError::Internal(format!("cleanup task join: {e}")))?
    }
}
