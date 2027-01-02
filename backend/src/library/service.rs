use crate::db::{bump_book_sync_versions, new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::jobs::{JobRunner, MaintenanceReport};
use crate::storage::{PresignedUrl, Storage, StreamedObject};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const ALLOWED_SHELF_STATUSES: [&str; 4] = ["unread", "reading", "finished", "archived"];
pub const RESTORE_RETRY_AFTER_MS: u64 = 2000;
const LAST_ACCESSED_THROTTLE_MS: i64 = 3_600_000;

fn validate_shelf_status(status: &str) -> Result<(), AppError> {
    if ALLOWED_SHELF_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!(
            "invalid shelf_status: {status}; expected one of unread, reading, finished, archived"
        )))
    }
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct InFlightRestoreGuard {
    in_flight: Arc<Mutex<HashSet<String>>>,
    file_id: String,
}
impl Drop for InFlightRestoreGuard {
    fn drop(&mut self) {
        let mut set = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        set.remove(&self.file_id);
    }
}

pub enum FileUrlOutcome {
    Ready(PresignedUrl),
    Restoring { retry_after_ms: u64 },
}

pub enum StreamOutcome {
    Ready(&'static str, StreamedObject),
    Restoring { retry_after_ms: u64 },
}

#[derive(Debug, Serialize)]
pub struct StorageStatusResponse {
    pub storage_backend: String,
    pub archive_backend: String,
    pub cold_evict_after_days: u64,
    pub local_book_count: i64,
    pub cold_book_count: i64,
    pub restoring_book_count: i64,
    pub unbacked_book_count: i64,
    pub local_bytes: i64,
    pub maintenance_running: bool,
    pub last_run_at: Option<i64>,
    pub last_report: Option<MaintenanceReport>,
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UploadInitInput {
    pub sha256: String,
    pub format: String,
    pub size_bytes: u64,
    pub filename: String,
    pub has_client_cover: bool,
}

#[derive(Debug, Serialize)]
pub struct UploadInitOutput {
    pub deduplicated: bool,
    pub file_id: String,
    pub book_id: Option<String>,
    pub book_upload: Option<PresignedUrl>,
    pub cover_upload: Option<PresignedUrl>,
    pub upload_mode: String,
    pub chunk_size_bytes: Option<u64>,
    pub total_chunks: Option<u32>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchBookHit {
    pub book_id: String,
    pub title: String,
    pub authors_json: String,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchNoteHit {
    pub annotation_id: String,
    pub book_id: String,
    pub quote_text: String,
    pub note_markdown: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResponse {
    pub books: Vec<SearchBookHit>,
    pub notes: Vec<SearchNoteHit>,
}

pub struct LibraryService {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    jobs: Arc<JobRunner>,
    max_epub_bytes: u64,
    max_pdf_bytes: u64,
    in_flight_restores: Arc<Mutex<HashSet<String>>>,
    storage_backend_name: String,
    archive_backend_name: String,
    cold_evict_after_days: u64,
}

impl LibraryService {
    pub fn new(
        pools: DbPools,
        storage: Arc<dyn Storage>,
        jobs: Arc<JobRunner>,
        max_epub_bytes: u64,
        max_pdf_bytes: u64,
    ) -> Self {
        Self {
            pools,
            storage,
            jobs,
            max_epub_bytes,
            max_pdf_bytes,
            in_flight_restores: Arc::new(Mutex::new(HashSet::new())),
            storage_backend_name: "local".into(),
            archive_backend_name: "none".into(),
            cold_evict_after_days: 14,
        }
    }

    pub fn with_storage_info(
        mut self,
        storage_backend: impl Into<String>,
        archive_backend: impl Into<String>,
        cold_evict_after_days: u64,
    ) -> Self {
        self.storage_backend_name = storage_backend.into();
        self.archive_backend_name = archive_backend.into();
        self.cold_evict_after_days = cold_evict_after_days;
        self
    }

    async fn next_sync_version(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, user_id: &str) -> Result<i64, AppError> {
        sqlx::query("UPDATE sync_counters SET current_version = current_version + 1 WHERE user_id = ?1")
            .bind(user_id)
            .execute(&mut **tx)
            .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?;
        Ok(ver)
    }

    async fn presign_book_upload(
        &self,
        storage_key: &str,
        file_id: &str,
        content_type: &str,
        size_bytes: u64,
    ) -> Result<(PresignedUrl, String, Option<u64>, Option<u32>), AppError> {
        if let Some(cs) = self.storage.chunk_size_bytes() {
            if cs > 0 && size_bytes > cs {
                let total_chunks = u32::try_from(size_bytes.div_ceil(cs))
                    .map_err(|_| AppError::PayloadTooLarge("file requires too many chunks".into()))?;
                let signed = self
                    .storage
                    .presign_chunked_put(
                        storage_key,
                        file_id,
                        size_bytes,
                        cs,
                        total_chunks,
                        Duration::from_secs(3600),
                    )
                    .await?;
                return Ok((signed, "chunked".into(), Some(cs), Some(total_chunks)));
            }
        }
        let signed = self
            .storage
            .presign_put(storage_key, content_type, size_bytes, Duration::from_secs(900))
            .await?;
        Ok((signed, "direct".into(), None, None))
    }

    pub async fn upload_init(&self, user_id: &str, input: UploadInitInput) -> Result<UploadInitOutput, AppError> {
        if input.sha256.len() != 64 || !input.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::BadRequest("sha256 must be 64 hex chars".into()));
        }
        let max = match input.format.as_str() {
            "epub" => self.max_epub_bytes,
            "pdf" => self.max_pdf_bytes,
            _ => return Err(AppError::BadRequest("format must be epub or pdf".into())),
        };
        if input.size_bytes == 0 || input.size_bytes > max {
            return Err(AppError::PayloadTooLarge("file exceeds size limit".into()));
        }

        let sha = input.sha256.to_lowercase();
        let now = now_ms();

        // Check existing ready file for instant deduplication
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT bf.id, b.id FROM book_files bf JOIN books b ON b.file_id = bf.id
             WHERE bf.sha256 = ?1 AND bf.parse_status = 'ready'",
        )
        .bind(&sha)
        .fetch_optional(&self.pools.read)
        .await?;

        if let Some((file_id, book_id)) = existing {
            let mut tx = self.pools.write.begin().await?;
            let ver = Self::next_sync_version(&mut tx, user_id).await?;
            sqlx::query(
                "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL)
                 ON CONFLICT(user_id, book_id) DO UPDATE SET deleted_at = NULL, sync_version = ?4, updated_at = ?5",
            )
            .bind(new_id())
            .bind(user_id)
            .bind(&book_id)
            .bind(ver)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;

            return Ok(UploadInitOutput {
                deduplicated: true,
                file_id,
                book_id: Some(book_id),
                book_upload: None,
                cover_upload: None,
                upload_mode: "direct".into(),
                chunk_size_bytes: None,
                total_chunks: None,
            });
        }

        // Resume an in-flight (uploading) row for the same sha256/uploader/format.
        // A row owned by someone else or with a different format is a true conflict.
        if let Some((file_id, storage_key, format, uploaded_by, existing_cover_key)) =
            sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>)>(
                "SELECT id, storage_key, format, uploaded_by, cover_key FROM book_files
                 WHERE sha256 = ?1 AND parse_status = 'uploading'",
            )
            .bind(&sha)
            .fetch_optional(&self.pools.read)
            .await?
        {
            if format != input.format || uploaded_by.as_deref() != Some(user_id) {
                return Err(AppError::Conflict(
                    "upload with same sha256 already in progress".into(),
                ));
            }
            let requested_cover_key =
                input.has_client_cover.then(|| format!("covers/{file_id}/thumb.webp"));
            let effective_cover_key = requested_cover_key.clone().or(existing_cover_key);
            sqlx::query(
                "UPDATE book_files
                 SET size_bytes = ?1, cover_key = COALESCE(?2, cover_key), updated_at = ?3
                 WHERE id = ?4",
            )
            .bind(input.size_bytes as i64)
            .bind(&requested_cover_key)
            .bind(now)
            .bind(&file_id)
            .execute(&self.pools.write)
            .await?;

            let content_type = if format == "epub" { "application/epub+zip" } else { "application/pdf" };
            let (book_upload, upload_mode, chunk_size_bytes, total_chunks) = self
                .presign_book_upload(&storage_key, &file_id, content_type, input.size_bytes)
                .await?;
            let cover_upload = match effective_cover_key {
                Some(ref ck) => Some(
                    self.storage
                        .presign_put(ck, "image/webp", 5 * 1024 * 1024, Duration::from_secs(900))
                        .await?,
                ),
                None => None,
            };

            return Ok(UploadInitOutput {
                deduplicated: false,
                file_id,
                book_id: None,
                book_upload: Some(book_upload),
                cover_upload,
                upload_mode,
                chunk_size_bytes,
                total_chunks,
            });
        }

        let file_id = new_id();
        let storage_key = format!("books/{}/{}.{}", &sha[..2], sha, input.format);
        let cover_key = input.has_client_cover.then(|| format!("covers/{file_id}/thumb.webp"));

        sqlx::query(
            "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, cover_key, uploaded_by, parse_status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'uploading', ?8, ?8)",
        )
        .bind(&file_id)
        .bind(&sha)
        .bind(&input.format)
        .bind(input.size_bytes as i64)
        .bind(&storage_key)
        .bind(&cover_key)
        .bind(user_id)
        .bind(now)
        .execute(&self.pools.write)
        .await
        .map_err(|_| AppError::Conflict("upload with same sha256 already in progress".into()))?;

        let content_type = if input.format == "epub" { "application/epub+zip" } else { "application/pdf" };
        let (book_upload, upload_mode, chunk_size_bytes, total_chunks) = self
            .presign_book_upload(&storage_key, &file_id, content_type, input.size_bytes)
            .await?;
        let cover_upload = match cover_key {
            Some(ref ck) => Some(
                self.storage
                    .presign_put(ck, "image/webp", 5 * 1024 * 1024, Duration::from_secs(900))
                    .await?,
            ),
            None => None,
        };

        Ok(UploadInitOutput {
            deduplicated: false,
            file_id,
            book_id: None,
            book_upload: Some(book_upload),
            cover_upload,
            upload_mode,
            chunk_size_bytes,
            total_chunks,
        })
    }

    pub async fn upload_complete(&self, user_id: &str, file_id: &str, filename: &str) -> Result<String, AppError> {
        let (storage_key, expected_size, cover_key, uploaded_by, sha256): (
            String,
            i64,
            Option<String>,
            Option<String>,
            String,
        ) = sqlx::query_as(
            "SELECT storage_key, size_bytes, cover_key, uploaded_by, sha256 FROM book_files
             WHERE id = ?1 AND parse_status = 'uploading'",
        )
        .bind(file_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("uploading file not found".into()))?;
        // Legacy/seed rows have uploaded_by NULL and remain completable; a row owned
        // by another user must not be completable by the caller.
        if let Some(owner) = uploaded_by {
            if owner != user_id {
                return Err(AppError::NotFound("uploading file not found".into()));
            }
        }

        self.storage
            .finalize_upload(&storage_key, file_id, expected_size as u64, &sha256)
            .await?;
        if let Some(ref ck) = cover_key {
            if self.storage.head(ck).await?.is_none() {
                return Err(AppError::BadRequest("client cover missing in storage".into()));
            }
        }

        let fallback_title = std::path::Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let book_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        sqlx::query(
            "UPDATE book_files SET parse_status = 'pending', last_accessed_at = ?1, updated_at = ?1 WHERE id = ?2",
        )
        .bind(now)
        .bind(file_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'embedded', ?4, ?4)",
        )
        .bind(&book_id)
        .bind(file_id)
        .bind(&fallback_title)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        )
        .bind(new_id())
        .bind(user_id)
        .bind(&book_id)
        .bind(ver)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        self.jobs.enqueue_parse(file_id, &fallback_title).await?;
        Ok(book_id)
    }

    async fn ensure_local_or_restore(
        &self,
        file_id: &str,
        storage_key: &str,
        storage_tier: &str,
        backed_up_at: Option<i64>,
        poll: bool,
    ) -> Result<bool, AppError> {
        let was_missing_on_disk = if storage_tier == "local" {
            if !self.jobs.has_local_storage() {
                return Ok(true);
            }
            if self.storage.head(storage_key).await?.is_none() {
                if backed_up_at.is_some() && self.jobs.has_archive() {
                    true
                } else {
                    return Err(AppError::NotFound("book file not found in storage".into()));
                }
            } else {
                return Ok(true);
            }
        } else {
            false
        };

        if !self.jobs.has_archive() {
            return Err(AppError::ServiceUnavailable(
                "云端归档未配置，无法取回已归档文件".into(),
            ));
        }

        // Acquire the singleflight slot before re-reading DB state so no request can
        // act on a stale 'cold' / restore_error snapshot after a restore just committed.
        let guard = {
            let mut set = self
                .in_flight_restores
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if set.contains(file_id) {
                return Ok(false);
            }
            set.insert(file_id.to_string());
            InFlightRestoreGuard {
                in_flight: self.in_flight_restores.clone(),
                file_id: file_id.to_string(),
            }
        };

        let fresh: Option<(String, Option<String>)> =
            sqlx::query_as("SELECT storage_tier, restore_error FROM book_files WHERE id = ?1")
                .bind(file_id)
                .fetch_optional(&self.pools.read)
                .await?;
        let Some((fresh_tier, fresh_restore_error)) = fresh else {
            return Err(AppError::NotFound("book file not found".into()));
        };

        if !was_missing_on_disk && fresh_tier == "local" {
            return Ok(true);
        }
        if was_missing_on_disk && self.storage.head(storage_key).await?.is_some() {
            return Ok(true);
        }
        if poll && fresh_tier == "cold" {
            if let Some(err) = fresh_restore_error {
                return Err(AppError::ServiceUnavailable(err));
            }
        }

        let now = now_ms();
        let was_missing_flag: i64 = if was_missing_on_disk { 1 } else { 0 };
        // Transition DB to 'restoring' before returning 202 so an immediate
        // ?poll=1 never observes stale 'cold' + restore_error. Guard against
        // racing with a concurrent transition back to 'local'.
        let updated = sqlx::query(
            "UPDATE book_files
             SET storage_tier = 'restoring', restore_error = NULL, updated_at = ?1
             WHERE id = ?2 AND (?3 = 1 OR storage_tier IN ('cold', 'restoring'))",
        )
        .bind(now)
        .bind(file_id)
        .bind(was_missing_flag)
        .execute(&self.pools.write)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(true);
        }

        let jobs = self.jobs.clone();
        let fid = file_id.to_string();
        tokio::spawn(async move {
            let _guard = guard;
            if let Err(e) = jobs.restore_book_file(&fid).await {
                tracing::warn!(file_id = %fid, error = %e, "on-demand cold book restore failed");
            }
        });

        Ok(false)
    }

    async fn touch_last_accessed(&self, file_id: &str, last_accessed_at: i64) {
        let now = now_ms();
        if now - last_accessed_at > LAST_ACCESSED_THROTTLE_MS {
            if let Err(e) = sqlx::query("UPDATE book_files SET last_accessed_at = ?1 WHERE id = ?2")
                .bind(now)
                .bind(file_id)
                .execute(&self.pools.write)
                .await
            {
                tracing::warn!(error = %e, file_id, "failed to update last_accessed_at");
            }
        }
    }

    pub async fn get_file_url(
        &self,
        user_id: &str,
        book_id: &str,
        poll: bool,
    ) -> Result<FileUrlOutcome, AppError> {
        let (file_id, storage_key, storage_tier, backed_up_at, last_accessed_at): (
            String,
            String,
            String,
            Option<i64>,
            i64,
        ) = sqlx::query_as(
            "SELECT bf.id, bf.storage_key, bf.storage_tier, bf.backed_up_at, bf.last_accessed_at
             FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not in user library".into()))?;

        if !self
            .ensure_local_or_restore(&file_id, &storage_key, &storage_tier, backed_up_at, poll)
            .await?
        {
            return Ok(FileUrlOutcome::Restoring {
                retry_after_ms: RESTORE_RETRY_AFTER_MS,
            });
        }

        let presigned = self
            .storage
            .presign_get(&storage_key, Duration::from_secs(900), None)
            .await?;
        self.touch_last_accessed(&file_id, last_accessed_at).await;
        Ok(FileUrlOutcome::Ready(presigned))
    }

    pub async fn stream_book_file(
        &self,
        user_id: &str,
        book_id: &str,
        range: Option<&str>,
        poll: bool,
    ) -> Result<StreamOutcome, AppError> {
        let (file_id, storage_key, format, storage_tier, backed_up_at, last_accessed_at): (
            String,
            String,
            String,
            String,
            Option<i64>,
            i64,
        ) = sqlx::query_as(
            "SELECT bf.id, bf.storage_key, bf.format, bf.storage_tier, bf.backed_up_at, bf.last_accessed_at
             FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not in user library".into()))?;

        if !self
            .ensure_local_or_restore(&file_id, &storage_key, &storage_tier, backed_up_at, poll)
            .await?
        {
            return Ok(StreamOutcome::Restoring {
                retry_after_ms: RESTORE_RETRY_AFTER_MS,
            });
        }

        let content_type = if format == "pdf" {
            "application/pdf"
        } else {
            "application/epub+zip"
        };
        let streamed = self.storage.open_stream(&storage_key, range).await?;
        self.touch_last_accessed(&file_id, last_accessed_at).await;
        Ok(StreamOutcome::Ready(content_type, streamed))
    }

    pub async fn get_storage_status(&self) -> Result<StorageStatusResponse, AppError> {
        let (
            local_book_count,
            cold_book_count,
            restoring_book_count,
            unbacked_book_count,
            local_bytes,
        ): (i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT
                 COALESCE(SUM(CASE WHEN storage_tier = 'local' THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN storage_tier = 'cold' THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN storage_tier = 'restoring' THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN backed_up_at IS NULL THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN storage_tier = 'local' THEN size_bytes ELSE 0 END), 0)
             FROM book_files
             WHERE parse_status = 'ready'",
        )
        .fetch_one(&self.pools.read)
        .await?;

        let snap = self.jobs.maintenance_snapshot();
        Ok(StorageStatusResponse {
            storage_backend: self.storage_backend_name.clone(),
            archive_backend: self.archive_backend_name.clone(),
            cold_evict_after_days: self.cold_evict_after_days,
            local_book_count,
            cold_book_count,
            restoring_book_count,
            unbacked_book_count,
            local_bytes,
            maintenance_running: snap.running,
            last_run_at: snap.last_run_at,
            last_report: snap.last_report,
            last_error: snap.last_error,
        })
    }

    pub fn trigger_maintenance(&self) -> Result<(), AppError> {
        self.jobs.clone().trigger_maintenance_async()
    }

    pub async fn get_cover_bytes(&self, user_id: &str, book_id: &str) -> Result<Vec<u8>, AppError> {
        let cover_key: Option<String> = sqlx::query_scalar(
            "SELECT bf.cover_key FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not found".into()))?;

        let key = cover_key.ok_or_else(|| AppError::NotFound("cover not available".into()))?;
        let tmp = std::env::temp_dir().join(format!("cover-{}.webp", new_id()));
        let _guard = TempFileGuard(tmp.clone());
        self.storage.download_to_file(&key, &tmp).await?;
        let bytes = tokio::fs::read(&tmp)
            .await
            .map_err(|e| AppError::Internal(format!("read cover: {e}")))?;
        Ok(bytes)
    }

    pub async fn retry_parse(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let (file_id, title): (String, String) = sqlx::query_as(
            "SELECT bf.id, b.title FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND bf.parse_status = 'failed'",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::BadRequest("book is not in failed parse state".into()))?;

        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        sqlx::query("UPDATE book_files SET parse_status = 'pending', parse_error = NULL, updated_at = ?1 WHERE id = ?2")
            .bind(now)
            .bind(&file_id)
            .execute(&mut *tx)
            .await?;
        bump_book_sync_versions(&mut tx, book_id, now).await?;
        tx.commit().await?;
        self.jobs.enqueue_parse(&file_id, &title).await
    }

    pub async fn update_book(
        &self,
        user_id: &str,
        role: &str,
        book_id: &str,
        custom_title: Option<String>,
        shelf_status: Option<String>,
        shared_title: Option<String>,
        shared_authors_json: Option<String>,
    ) -> Result<(), AppError> {
        if let Some(ref status) = shelf_status {
            validate_shelf_status(status)?;
        }
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;

        if custom_title.is_some() || shelf_status.is_some() {
            sqlx::query(
                "UPDATE user_books
                 SET custom_title = COALESCE(?1, custom_title),
                     shelf_status = COALESCE(?2, shelf_status),
                     sync_version = ?3,
                     updated_at = ?4
                 WHERE user_id = ?5 AND book_id = ?6 AND deleted_at IS NULL",
            )
            .bind(&custom_title)
            .bind(&shelf_status)
            .bind(ver)
            .bind(now)
            .bind(user_id)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;
        }

        if shared_title.is_some() || shared_authors_json.is_some() {
            if role != "admin" {
                return Err(AppError::Forbidden("only admin can edit shared book metadata".into()));
            }
            sqlx::query(
                "UPDATE books
                 SET title = COALESCE(?1, title),
                     authors_json = COALESCE(?2, authors_json),
                     metadata_source = 'manual',
                     updated_at = ?3
                 WHERE id = ?4",
            )
            .bind(&shared_title)
            .bind(&shared_authors_json)
            .bind(now)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;

            bump_book_sync_versions(&mut tx, book_id, now).await?;
        }

        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_user_book(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "UPDATE user_books SET deleted_at = ?1, sync_version = ?2, updated_at = ?1
             WHERE user_id = ?3 AND book_id = ?4 AND deleted_at IS NULL",
        )
        .bind(now)
        .bind(ver)
        .bind(user_id)
        .bind(book_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn search_fts(&self, user_id: &str, query: &str, scope: &str) -> Result<SearchResponse, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(SearchResponse { books: vec![], notes: vec![] });
        }

        let like_pattern = format!("%{}%", escape_like(trimmed));
        let use_fts = trimmed.chars().count() >= 3;
        let fts_expr = format!("\"{}\"", trimmed.replace('"', "\"\""));
        let include_books = scope == "all" || scope == "books";
        let include_notes = scope == "all" || scope == "notes";

        let books = if include_books {
            if use_fts {
                sqlx::query_as::<_, SearchBookHit>(
                    "SELECT b.id AS book_id, b.title, b.authors_json
                     FROM books_fts f
                     JOIN books b ON b.rowid = f.rowid
                     JOIN user_books ub ON ub.book_id = b.id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL AND books_fts MATCH ?2
                     UNION
                     SELECT b.id AS book_id, b.title, b.authors_json
                     FROM user_books ub
                     JOIN books b ON b.id = ub.book_id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL
                       AND COALESCE(ub.custom_title, '') LIKE ?3 ESCAPE '\\'
                     LIMIT 30",
                )
                .bind(user_id)
                .bind(&fts_expr)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            } else {
                sqlx::query_as::<_, SearchBookHit>(
                    "SELECT b.id AS book_id, b.title, b.authors_json
                     FROM user_books ub
                     JOIN books b ON b.id = ub.book_id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL
                       AND (b.title LIKE ?2 ESCAPE '\\'
                         OR b.authors_json LIKE ?2 ESCAPE '\\'
                         OR COALESCE(ub.custom_title, '') LIKE ?2 ESCAPE '\\'
                         OR COALESCE(b.description, '') LIKE ?2 ESCAPE '\\')
                     LIMIT 30",
                )
                .bind(user_id)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            }
        } else {
            vec![]
        };

        let notes = if include_notes {
            if use_fts {
                sqlx::query_as::<_, SearchNoteHit>(
                    "SELECT a.id AS annotation_id, a.book_id, a.quote_text, a.note_markdown
                     FROM annotations_fts f
                     JOIN annotations a ON a.rowid = f.rowid
                     WHERE a.user_id = ?1 AND a.deleted_at IS NULL AND annotations_fts MATCH ?2
                     LIMIT 50",
                )
                .bind(user_id)
                .bind(&fts_expr)
                .fetch_all(&self.pools.read)
                .await?
            } else {
                sqlx::query_as::<_, SearchNoteHit>(
                    "SELECT a.id AS annotation_id, a.book_id, a.quote_text, a.note_markdown
                     FROM annotations a
                     WHERE a.user_id = ?1 AND a.deleted_at IS NULL
                       AND (a.quote_text LIKE ?2 ESCAPE '\\' OR a.note_markdown LIKE ?2 ESCAPE '\\')
                     LIMIT 50",
                )
                .bind(user_id)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            }
        } else {
            vec![]
        };

        Ok(SearchResponse { books, notes })
    }
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::archive::ArchiveBackend;
    use crate::storage::local::LocalDiskStorage;
    use async_trait::async_trait;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingArchive {
        downloads: AtomicUsize,
    }

    #[async_trait]
    impl ArchiveBackend for CountingArchive {
        async fn upload_file(&self, _local_path: &Path, _remote_path: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn download_file(&self, _remote_path: &str, _dest_path: &Path) -> Result<(), AppError> {
            self.downloads.fetch_add(1, Ordering::SeqCst);
            Err(AppError::Internal("should not download".into()))
        }
        async fn stat_file(&self, _remote_path: &str) -> Result<Option<u64>, AppError> {
            Ok(None)
        }
        async fn move_to_trash(&self, _src: &str, _trash: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn prune_older_than(&self, _dir: &str, _days: u64) -> Result<(), AppError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn ensure_local_or_restore_rereads_db_after_acquiring_singleflight_slot() {
        let pools = DbPools::connect_in_memory().await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let local = Arc::new(LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "test-secret-key-at-least-32-bytes".into(),
        ));
        let archive = Arc::new(CountingArchive {
            downloads: AtomicUsize::new(0),
        });
        let jobs = Arc::new(JobRunner::with_archive(
            pools.clone(),
            local.clone(),
            Some(local.clone()),
            Some(archive.clone()),
            24,
            14,
        ));
        let lib = LibraryService::new(
            pools.clone(),
            local.clone(),
            jobs,
            200 * 1024 * 1024,
            500 * 1024 * 1024,
        );

        let now = now_ms();
        let file_id = new_id();
        let storage_key = "books/aa/stale-race.epub";
        sqlx::query(
            "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, storage_tier, backed_up_at, restore_error, last_accessed_at, created_at, updated_at)
             VALUES (?1, ?2, 'epub', 10, ?3, 'ready', 'local', ?4, NULL, ?4, ?4, ?4)",
        )
        .bind(&file_id)
        .bind(format!("{}{}", new_id().replace('-', ""), new_id().replace('-', "")))
        .bind(storage_key)
        .bind(now)
        .execute(&pools.write)
        .await
        .unwrap();

        // Simulate stale initial read saying 'cold' after an in-flight restore just committed 'local'
        assert!(lib
            .ensure_local_or_restore(&file_id, storage_key, "cold", Some(now), false)
            .await
            .unwrap());
        assert!(lib
            .ensure_local_or_restore(&file_id, storage_key, "cold", Some(now), true)
            .await
            .unwrap());

        let tier: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
            .bind(&file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
        assert_eq!(tier, "local");
        assert_eq!(archive.downloads.load(Ordering::SeqCst), 0);
        assert!(lib
            .in_flight_restores
            .lock()
            .unwrap()
            .is_empty());
    }
}
