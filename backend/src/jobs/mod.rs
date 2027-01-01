use crate::db::{bump_book_sync_versions, new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::parser::parse_book_file;
use crate::storage::Storage;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

#[derive(Debug, Serialize, Deserialize)]
pub struct ParseBookPayload {
    pub file_id: String,
    pub fallback_title: String,
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub struct JobRunner {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    semaphore: Arc<Semaphore>, // Single concurrency on 1 vCPU VPS
    notify: Arc<Notify>,
}

impl JobRunner {
    pub fn new(pools: DbPools, storage: Arc<dyn Storage>) -> Self {
        Self {
            pools,
            storage,
            semaphore: Arc::new(Semaphore::new(1)),
            notify: Arc::new(Notify::new()),
        }
    }

    pub fn notify(&self) {
        self.notify.notify_one();
    }

    pub fn spawn_background(self: Arc<Self>) {
        let worker = self.clone();
        tokio::spawn(async move {
            if let Err(e) = worker.reset_stale_running().await {
                tracing::error!(error = %e, "failed to reset stale running jobs");
            }
            loop {
                match worker.run_once().await {
                    Ok(true) => continue,
                    Ok(false) => {
                        tokio::select! {
                            _ = worker.notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        }
                    }
                    Err(e) => {
                        tracing::error!(error = %e, "job runner tick error");
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                }
            }
        });

        let gc = self;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(24 * 3600));
            loop {
                interval.tick().await;
                let stale_24h = 24 * 3600 * 1000;
                let retention_30d = 30 * 24 * 3600 * 1000;
                if let Err(e) = gc.run_gc(stale_24h, retention_30d).await {
                    tracing::error!(error = %e, "daily orphan gc failed");
                }
            }
        });
    }

    pub async fn reset_stale_running(&self) -> Result<u64, AppError> {
        let res = sqlx::query(
            "UPDATE jobs SET status = 'queued', updated_at = ?1 WHERE status = 'running'",
        )
        .bind(now_ms())
        .execute(&self.pools.write)
        .await?;
        Ok(res.rows_affected())
    }

    pub async fn enqueue_parse(&self, file_id: &str, fallback_title: &str) -> Result<(), AppError> {
        let payload = serde_json::to_string(&ParseBookPayload {
            file_id: file_id.to_string(),
            fallback_title: fallback_title.to_string(),
        })
        .map_err(|e| AppError::Internal(format!("serialize job: {e}")))?;
        let now = now_ms();
        sqlx::query(
            "INSERT INTO jobs (id, job_type, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
             VALUES (?1, 'parse_book', ?2, 'queued', 0, 3, ?3, ?3, ?3)",
        )
        .bind(new_id())
        .bind(payload)
        .bind(now)
        .execute(&self.pools.write)
        .await?;
        self.notify();
        Ok(())
    }

    pub async fn run_once(&self) -> Result<bool, AppError> {
        let _permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| AppError::Internal(format!("semaphore: {e}")))?;

        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let job: Option<(String, String, String, i64, i64)> = sqlx::query_as(
            "SELECT id, job_type, payload_json, attempts, max_attempts
             FROM jobs WHERE status = 'queued' AND run_after <= ?1
             ORDER BY created_at ASC LIMIT 1",
        )
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;

        let Some((job_id, job_type, payload_json, attempts, max_attempts)) = job else {
            tx.rollback().await?;
            return Ok(false);
        };

        sqlx::query("UPDATE jobs SET status = 'running', attempts = ?1, updated_at = ?2 WHERE id = ?3")
            .bind(attempts + 1)
            .bind(now)
            .bind(&job_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;

        let outcome = if job_type == "parse_book" {
            self.execute_parse_job(&payload_json).await
        } else {
            Err(AppError::Internal(format!("unknown job type: {job_type}")))
        };

        let done_now = now_ms();
        match outcome {
            Ok(()) => {
                sqlx::query("UPDATE jobs SET status = 'done', updated_at = ?1 WHERE id = ?2")
                    .bind(done_now)
                    .bind(&job_id)
                    .execute(&self.pools.write)
                    .await?;
            }
            Err(e) => {
                let err_msg = e.to_string();
                let next_status = if attempts + 1 >= max_attempts { "failed" } else { "queued" };
                let backoff_ms = 30_000 * (attempts + 1);
                sqlx::query(
                    "UPDATE jobs SET status = ?1, run_after = ?2, last_error = ?3, updated_at = ?4 WHERE id = ?5",
                )
                .bind(next_status)
                .bind(done_now + backoff_ms)
                .bind(&err_msg)
                .bind(done_now)
                .bind(&job_id)
                .execute(&self.pools.write)
                .await?;

                if next_status == "failed" {
                    if let Ok(p) = serde_json::from_str::<ParseBookPayload>(&payload_json) {
                        let mut tx = self.pools.write.begin().await?;
                        sqlx::query(
                            "UPDATE book_files SET parse_status = 'failed', parse_error = ?1, updated_at = ?2 WHERE id = ?3",
                        )
                        .bind(&err_msg)
                        .bind(done_now)
                        .bind(&p.file_id)
                        .execute(&mut *tx)
                        .await?;
                        let book_id: Option<String> =
                            sqlx::query_scalar("SELECT id FROM books WHERE file_id = ?1")
                                .bind(&p.file_id)
                                .fetch_optional(&mut *tx)
                                .await?;
                        if let Some(book_id) = book_id {
                            bump_book_sync_versions(&mut tx, &book_id, done_now).await?;
                        }
                        tx.commit().await?;
                    }
                }
            }
        }
        Ok(true)
    }

    async fn execute_parse_job(&self, payload_json: &str) -> Result<(), AppError> {
        let payload: ParseBookPayload = serde_json::from_str(payload_json)
            .map_err(|e| AppError::Internal(format!("invalid payload: {e}")))?;

        let (format, storage_key, existing_cover): (String, String, Option<String>) = sqlx::query_as(
            "SELECT format, storage_key, cover_key FROM book_files WHERE id = ?1",
        )
        .bind(&payload.file_id)
        .fetch_one(&self.pools.read)
        .await?;

        let tmp_path = std::env::temp_dir().join(format!("books-parse-{}.{}", payload.file_id, format));
        let _guard = TempFileGuard(tmp_path.clone());
        self.storage.download_to_file(&storage_key, &tmp_path).await?;

        let path_clone = tmp_path.clone();
        let fmt_clone = format.clone();
        let fallback = payload.fallback_title.clone();
        let parsed = tokio::task::spawn_blocking(move || parse_book_file(&path_clone, &fmt_clone, &fallback))
            .await
            .map_err(|e| AppError::Internal(format!("spawn_blocking: {e}")))??;

        let cover_key = if let Some(webp) = parsed.cover_webp {
            let key = format!("covers/{}/thumb.webp", payload.file_id);
            self.storage.put_bytes(&key, webp, "image/webp").await?;
            Some(key)
        } else {
            existing_cover
        };

        let authors_json = serde_json::to_string(&parsed.authors).unwrap_or_else(|_| "[]".into());
        let toc_json = serde_json::to_string(&parsed.toc).unwrap_or_else(|_| "[]".into());
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        sqlx::query(
            "UPDATE book_files SET parse_status = 'ready', parse_error = NULL, cover_key = ?1,
             page_count = ?2, toc_json = ?3, updated_at = ?4 WHERE id = ?5",
        )
        .bind(&cover_key)
        .bind(parsed.page_count)
        .bind(&toc_json)
        .bind(now)
        .bind(&payload.file_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE books SET title = ?1, authors_json = ?2, publisher = ?3, isbn = ?4,
             language = ?5, description = ?6, published_at = ?7, updated_at = ?8 WHERE file_id = ?9",
        )
        .bind(&parsed.title)
        .bind(&authors_json)
        .bind(&parsed.publisher)
        .bind(&parsed.isbn)
        .bind(&parsed.language)
        .bind(&parsed.description)
        .bind(&parsed.published_at)
        .bind(now)
        .bind(&payload.file_id)
        .execute(&mut *tx)
        .await?;

        let book_id: Option<String> = sqlx::query_scalar("SELECT id FROM books WHERE file_id = ?1")
            .bind(&payload.file_id)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(book_id) = book_id {
            bump_book_sync_versions(&mut tx, &book_id, now).await?;
        }

        tx.commit().await?;
        Ok(())
    }

    pub async fn run_gc(&self, stale_uploading_ms: i64, orphan_retention_ms: i64) -> Result<usize, AppError> {
        let now = now_ms();
        let uploading_cutoff = now - stale_uploading_ms;
        let orphan_cutoff = now - orphan_retention_ms;

        let targets: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT bf.id, bf.storage_key, bf.cover_key
             FROM book_files bf
             WHERE (bf.parse_status = 'uploading' AND bf.created_at <= ?1)
                OR (
                    NOT EXISTS (
                        SELECT 1 FROM books b
                        JOIN user_books ub ON ub.book_id = b.id
                        WHERE b.file_id = bf.id AND (ub.deleted_at IS NULL OR ub.deleted_at > ?2)
                    )
                    AND bf.updated_at <= ?2
                )",
        )
        .bind(uploading_cutoff)
        .bind(orphan_cutoff)
        .fetch_all(&self.pools.read)
        .await?;

        let mut cleaned = 0;
        for (id, storage_key, cover_key) in targets {
            let _ = self.storage.delete(&storage_key).await;
            if let Some(ck) = cover_key {
                let _ = self.storage.delete(&ck).await;
            }
            sqlx::query("DELETE FROM book_files WHERE id = ?1")
                .bind(&id)
                .execute(&self.pools.write)
                .await?;
            cleaned += 1;
        }
        Ok(cleaned)
    }
}
