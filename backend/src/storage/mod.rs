pub mod archive;
pub mod local;
pub mod r2;

use crate::config::StorageBackendConfig;
use crate::error::AppError;
use async_trait::async_trait;
use axum::body::Body;
use axum::http::StatusCode;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Serialize)]
pub struct PresignedUrl {
    pub url: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ObjectMeta {
    pub size_bytes: u64,
}

pub struct StreamedObject {
    pub body: Body,
    pub status: StatusCode,
    pub content_length: Option<u64>,
    pub content_range: Option<String>,
}

#[async_trait]
pub trait Storage: Send + Sync {
    async fn presign_put(
        &self,
        key: &str,
        content_type: &str,
        size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError>;

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError>;

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError>;
    async fn put_bytes(&self, key: &str, data: Vec<u8>, content_type: &str) -> Result<(), AppError>;
    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError>;
    async fn open_stream(&self, key: &str, range: Option<&str>) -> Result<StreamedObject, AppError>;
    async fn delete(&self, key: &str) -> Result<(), AppError>;

    fn chunk_size_bytes(&self) -> Option<u64> {
        None
    }

    async fn presign_chunked_put(
        &self,
        key: &str,
        _upload_id: &str,
        size_bytes: u64,
        _chunk_size: u64,
        _total_chunks: u32,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        self.presign_put(key, "application/octet-stream", size_bytes, ttl)
            .await
    }

    async fn finalize_upload(
        &self,
        key: &str,
        _upload_id: &str,
        expected_size: u64,
        _expected_sha256: &str,
    ) -> Result<(), AppError> {
        let meta = self
            .head(key)
            .await?
            .ok_or_else(|| AppError::BadRequest("book file not found in storage".into()))?;
        if meta.size_bytes != expected_size {
            return Err(AppError::BadRequest("uploaded file size mismatch".into()));
        }
        Ok(())
    }

    async fn cleanup_stale_chunks(&self, _max_age_ms: i64) -> Result<usize, AppError> {
        Ok(0)
    }
}

pub fn validate_key(key: &str) -> Result<(), AppError> {
    if key.is_empty() || key.starts_with('/') || key.contains("..") || key.contains('\\') {
        return Err(AppError::BadRequest("invalid storage key".into()));
    }
    Ok(())
}

pub struct StorageBundle {
    pub storage: Arc<dyn Storage>,
    pub local: Option<Arc<local::LocalDiskStorage>>,
}

pub fn build_storage(
    cfg: &StorageBackendConfig,
    upload_chunk_bytes: u64,
) -> Result<StorageBundle, AppError> {
    match cfg {
        StorageBackendConfig::Local {
            root_dir,
            public_base_url,
            hmac_secret,
        } => {
            let local = Arc::new(
                local::LocalDiskStorage::new(
                    PathBuf::from(root_dir),
                    public_base_url.clone(),
                    hmac_secret.clone(),
                )
                .with_chunk_size(upload_chunk_bytes),
            );
            Ok(StorageBundle {
                storage: local.clone(),
                local: Some(local),
            })
        }
        StorageBackendConfig::R2 {
            endpoint,
            bucket,
            access_key_id,
            secret_access_key,
            region,
        } => {
            let r2 = Arc::new(r2::R2Storage::new(
                endpoint,
                bucket,
                access_key_id,
                secret_access_key,
                region,
            )?);
            Ok(StorageBundle {
                storage: r2,
                local: None,
            })
        }
    }
}
