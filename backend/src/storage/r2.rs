use super::{validate_key, ObjectMeta, PresignedUrl, Storage, StreamedObject};
use crate::db::now_ms;
use crate::error::AppError;
use async_trait::async_trait;
use axum::body::Body;
use axum::http::StatusCode;
use futures_util::StreamExt;
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use url::Url;

/// Map a non-success R2/S3 HTTP status code to a uniform `AppError`.
///
/// 416 Range Not Satisfiable is a client error (bad Range header), not an
/// internal storage failure, so it maps to `BadRequest`.
pub fn map_r2_http_status(status: u16, context: &str) -> AppError {
    match status {
        416 => AppError::BadRequest("range not satisfiable".into()),
        404 => AppError::NotFound("object not found".into()),
        _ => AppError::Internal(format!("{context} status {status}")),
    }
}

pub struct R2Storage {
    bucket: Bucket,
    credentials: Credentials,
    http: reqwest::Client,
}

impl R2Storage {
    pub fn new(
        endpoint: &str,
        bucket_name: &str,
        access_key_id: &str,
        secret_access_key: &str,
        region: &str,
    ) -> Result<Self, AppError> {
        let url = Url::parse(endpoint)
            .map_err(|e| AppError::Internal(format!("invalid R2 endpoint: {e}")))?;
        let bucket = Bucket::new(url, UrlStyle::Path, bucket_name.to_string(), region.to_string())
            .map_err(|e| AppError::Internal(format!("invalid R2 bucket: {e}")))?;
        let credentials = Credentials::new(access_key_id.to_string(), secret_access_key.to_string());
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| AppError::Internal(format!("reqwest init: {e}")))?;
        Ok(Self {
            bucket,
            credentials,
            http,
        })
    }
}

#[async_trait]
impl Storage for R2Storage {
    async fn presign_put(
        &self,
        key: &str,
        _content_type: &str,
        _size_bytes: u64,
        ttl: Duration,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let action = self.bucket.put_object(Some(&self.credentials), key);
        let url = action.sign(ttl);
        Ok(PresignedUrl {
            url: url.to_string(),
            expires_at_ms: now_ms() + ttl.as_millis() as i64,
        })
    }

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        _download_filename: Option<&str>,
    ) -> Result<PresignedUrl, AppError> {
        validate_key(key)?;
        let action = self.bucket.get_object(Some(&self.credentials), key);
        let url = action.sign(ttl);
        Ok(PresignedUrl {
            url: url.to_string(),
            expires_at_ms: now_ms() + ttl.as_millis() as i64,
        })
    }

    async fn head(&self, key: &str) -> Result<Option<ObjectMeta>, AppError> {
        validate_key(key)?;
        let url = self.bucket.head_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let resp = self
            .http
            .head(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 head failed: {e}")))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!("R2 head status {}", resp.status())));
        }
        let size_bytes = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        Ok(Some(ObjectMeta { size_bytes }))
    }

    async fn put_bytes(&self, key: &str, data: Vec<u8>, content_type: &str) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(120));
        let resp = self
            .http
            .put(url)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(data)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 put failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(AppError::Internal(format!("R2 put status {}", resp.status())));
        }
        Ok(())
    }

    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.get_object(Some(&self.credentials), key).sign(Duration::from_secs(300));
        let resp = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 get failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(map_r2_http_status(resp.status().as_u16(), "R2 get"));
        }
        let mut file = tokio::fs::File::create(dest)
            .await
            .map_err(|e| AppError::Internal(format!("create temp file: {e}")))?;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| AppError::Internal(format!("R2 stream: {e}")))?;
            file.write_all(&bytes)
                .await
                .map_err(|e| AppError::Internal(format!("write temp file: {e}")))?;
        }
        file.flush()
            .await
            .map_err(|e| AppError::Internal(format!("flush temp file: {e}")))?;
        Ok(())
    }

    async fn open_stream(&self, key: &str, range: Option<&str>) -> Result<StreamedObject, AppError> {
        validate_key(key)?;
        let url = self.bucket.get_object(Some(&self.credentials), key).sign(Duration::from_secs(300));
        let mut req = self.http.get(url);
        if let Some(r) = range {
            req = req.header(reqwest::header::RANGE, r);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 stream get failed: {e}")))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(AppError::NotFound("object not found".into()));
        }
        if !resp.status().is_success() {
            return Err(map_r2_http_status(resp.status().as_u16(), "R2 stream"));
        }
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
        let content_length = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        let content_range = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let body = Body::from_stream(resp.bytes_stream());
        Ok(StreamedObject {
            body,
            status,
            content_length,
            content_range,
        })
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        validate_key(key)?;
        let url = self.bucket.delete_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let resp = self
            .http
            .delete(url)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("R2 delete failed: {e}")))?;
        if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
            return Err(AppError::Internal(format!("R2 delete status {}", resp.status())));
        }
        Ok(())
    }

    fn chunk_size_bytes(&self) -> Option<u64> {
        None
    }
}
