use super::{validate_key, ObjectMeta, PresignedUrl, Storage, StreamedObject};
use crate::db::now_ms;
use crate::error::AppError;
use async_trait::async_trait;
use axum::body::Body;
use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use http_range_header::parse_range_header;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio_util::io::ReaderStream;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalTokenClaims {
    pub op: String, // "put" | "get"
    pub key: String,
    pub max_bytes: Option<u64>,
    pub exp_ms: i64,
}

pub struct LocalDiskStorage {
    root_dir: PathBuf,
    public_base_url: Option<String>,
    hmac_secret: Vec<u8>,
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
        }
    }

    fn direct_url(&self, token: &str) -> String {
        match &self.public_base_url {
            Some(base) => format!("{base}/api/storage/direct/{token}"),
            None => format!("/api/storage/direct/{token}"),
        }
    }

    pub fn object_path(&self, key: &str) -> Result<PathBuf, AppError> {
        validate_key(key)?;
        Ok(self.root_dir.join(key))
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
}
