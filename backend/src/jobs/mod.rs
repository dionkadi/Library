use crate::db::{bump_book_sync_versions, new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::parser::parse_book_file;
use crate::storage::archive::{
    remote_book_path, remote_db_path, remote_trash_path, ArchiveBackend,
};
use crate::storage::local::LocalDiskStorage;
use crate::storage::Storage;
use flate2::{write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::OffsetDateTime;
use tokio::sync::{Notify, Semaphore};

const STALE_UPLOADING_MS: i64 = 24 * 3600 * 1000;
const ORPHAN_RETENTION_MS: i64 = 30 * 24 * 3600 * 1000;
const DB_SNAPSHOT_RETENTION_DAYS: u64 = 30;
const TRASH_RETENTION_DAYS: u64 = 60;

#[derive(Debug, Serialize, Deserialize)]
pub struct ParseBookPayload {
    pub file_id: String,
    pub fallback_title: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct MaintenanceReport {
    pub books_backed_up: usize,
    pub covers_backed_up: usize,
    pub db_snapshot_uploaded: bool,
    pub books_evicted: usize,
    pub orphans_cleaned: usize,
    pub stale_chunks_cleaned: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct MaintenanceStateSnapshot {
    pub running: bool,
    pub last_run_at: Option<i64>,
    pub last_report: Option<MaintenanceReport>,
    pub last_error: Option<String>,
}

struct TempFileGuard(Option<PathBuf>);
impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(ref path) = self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

struct MaintenanceRunGuard {
    state: Arc<Mutex<MaintenanceStateSnapshot>>,
    completed: bool,
}
impl MaintenanceRunGuard {
    fn finish(mut self, result: &Result<MaintenanceReport, AppError>) {
        self.completed = true;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.running = false;
        state.last_run_at = Some(now_ms());
        match result {
            Ok(report) => {
                state.last_report = Some(report.clone());
                state.last_error = None;
            }
            Err(err) => {
                state.last_error = Some(err.to_string());
            }
        }
    }
}
impl Drop for MaintenanceRunGuard {
    fn drop(&mut self) {
        if !self.completed {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.running = false;
            state.last_run_at = Some(now_ms());
            state.last_error = Some("maintenance interrupted".into());
        }
    }
}

fn format_utc_compact_ts(dt: OffsetDateTime) -> String {
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    )
}

fn format_utc_date(dt: OffsetDateTime) -> String {
    format!("{:04}-{:02}-{:02}", dt.year(), dt.month() as u8, dt.day())
}

pub struct JobRunner {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    local_storage: Option<Arc<LocalDiskStorage>>,
    archive: Option<Arc<dyn ArchiveBackend>>,
    backup_interval_hours: u64,
    cold_evict_after_days: u64,
    semaphore: Arc<Semaphore>, // Single concurrency on 1 vCPU VPS
    notify: Arc<Notify>,
    maintenance_state: Arc<Mutex<MaintenanceStateSnapshot>>,
}

impl JobRunner {
    pub fn new(pools: DbPools, storage: Arc<dyn Storage>) -> Self {
        Self::with_archive(pools, storage, None, None, 24, 14)
    }

    pub fn with_archive(
        pools: DbPools,
        storage: Arc<dyn Storage>,
        local_storage: Option<Arc<LocalDiskStorage>>,
        archive: Option<Arc<dyn ArchiveBackend>>,
        backup_interval_hours: u64,
        cold_evict_after_days: u64,
    ) -> Self {
        Self {
            pools,
            storage,
            local_storage,
            archive,
            backup_interval_hours: backup_interval_hours.max(1),
            cold_evict_after_days,
            semaphore: Arc::new(Semaphore::new(1)),
            notify: Arc::new(Notify::new()),
            maintenance_state: Arc::new(Mutex::new(MaintenanceStateSnapshot::default())),
        }
    }

    pub fn has_archive(&self) -> bool {
        self.archive.is_some()
    }

    pub fn has_local_storage(&self) -> bool {
        self.local_storage.is_some()
    }

    pub fn notify(&self) {
        self.notify.notify_one();
    }

    pub fn maintenance_snapshot(&self) -> MaintenanceStateSnapshot {
        self.maintenance_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn try_begin_maintenance(&self) -> Result<MaintenanceRunGuard, AppError> {
        let mut state = self
            .maintenance_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.running {
            return Err(AppError::Conflict("maintenance already running".into()));
        }
        state.running = true;
        Ok(MaintenanceRunGuard {
            state: self.maintenance_state.clone(),
            completed: false,
        })
    }

    pub fn trigger_maintenance_async(self: Arc<Self>) -> Result<(), AppError> {
        let guard = self.try_begin_maintenance()?;
        tokio::spawn(async move {
            let result = self.run_maintenance_inner().await;
            if let Err(ref e) = result {
                tracing::error!(error = %e, "manual maintenance run failed");
            }
            guard.finish(&result);
        });
        Ok(())
    }

    pub async fn run_maintenance(&self) -> Result<MaintenanceReport, AppError> {
        let guard = self.try_begin_maintenance()?;
        let result = self.run_maintenance_inner().await;
        guard.finish(&result);
        result
    }

    async fn run_maintenance_inner(&self) -> Result<MaintenanceReport, AppError> {
        let mut report = MaintenanceReport::default();

        if let Some(archive) = self.archive.as_deref() {
            if let Some(local) = self.local_storage.as_deref() {
                let (books_backed_up, covers_backed_up) =
                    self.backup_books_and_covers(local, archive).await?;
                report.books_backed_up = books_backed_up;
                report.covers_backed_up = covers_backed_up;
            }

            self.upload_sqlite_snapshot(archive).await?;
            report.db_snapshot_uploaded = true;

            if self.local_storage.is_some() && self.cold_evict_after_days > 0 {
                report.books_evicted = self.evict_cold_books(archive).await?;
            }
        }

        let (orphans_cleaned, stale_chunks_cleaned) =
            self.run_gc_inner(STALE_UPLOADING_MS, ORPHAN_RETENTION_MS)
                .await?;
        report.orphans_cleaned = orphans_cleaned;
        report.stale_chunks_cleaned = stale_chunks_cleaned;

        Ok(report)
    }

    async fn backup_books_and_covers(
        &self,
        local: &LocalDiskStorage,
        archive: &dyn ArchiveBackend,
    ) -> Result<(usize, usize), AppError> {
        let mut books_backed_up = 0usize;
        let books: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT id, storage_key, size_bytes
             FROM book_files
             WHERE parse_status = 'ready' AND storage_tier = 'local' AND backed_up_at IS NULL",
        )
        .fetch_all(&self.pools.read)
        .await?;

        for (id, storage_key, size_bytes) in books {
            let Ok(expected_size) = u64::try_from(size_bytes) else {
                tracing::warn!(file_id = %id, size_bytes, "skipping backup for negative size");
                continue;
            };
            let local_path = match local.object_path(&storage_key) {
                Ok(p) => p,
                Err(e) => {
                    tracing::warn!(file_id = %id, storage_key = %storage_key, error = %e, "invalid local book path during backup");
                    continue;
                }
            };
            if !tokio::fs::try_exists(&local_path).await.unwrap_or(false) {
                tracing::warn!(
                    file_id = %id,
                    path = %local_path.display(),
                    "local book file missing during backup"
                );
                continue;
            }
            let remote = match remote_book_path(&storage_key) {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!(file_id = %id, storage_key = %storage_key, error = %e, "invalid remote book path during backup");
                    continue;
                }
            };
            if let Err(e) = archive.upload_file(&local_path, &remote).await {
                tracing::warn!(file_id = %id, remote = %remote, error = %e, "book backup upload failed; continuing");
                continue;
            }
            let stat = match archive.stat_file(&remote).await {
                Ok(s) => s,
                Err(e) => {
                    tracing::warn!(file_id = %id, remote = %remote, error = %e, "book backup stat failed; keeping backed_up_at NULL");
                    continue;
                }
            };
            match stat {
                Some(remote_size) if remote_size == expected_size => {
                    let now = now_ms();
                    if let Err(e) = sqlx::query(
                        "UPDATE book_files
                         SET backed_up_at = ?1, updated_at = ?1
                         WHERE id = ?2 AND storage_tier = 'local'",
                    )
                    .bind(now)
                    .bind(&id)
                    .execute(&self.pools.write)
                    .await
                    {
                        tracing::warn!(file_id = %id, error = %e, "failed to record backed_up_at; continuing");
                        continue;
                    }
                    books_backed_up += 1;
                }
                actual => {
                    tracing::warn!(
                        file_id = %id,
                        expected_size,
                        actual = ?actual,
                        "remote backup size mismatch after upload; keeping backed_up_at NULL"
                    );
                }
            }
        }

        let mut covers_backed_up = 0usize;
        let covers: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, cover_key
             FROM book_files
             WHERE cover_key IS NOT NULL AND cover_backed_up_at IS NULL",
        )
        .fetch_all(&self.pools.read)
        .await?;

        for (id, cover_key) in covers {
            let local_path = match local.object_path(&cover_key) {
                Ok(p) => p,
                Err(e) => {
                    tracing::warn!(file_id = %id, cover_key = %cover_key, error = %e, "invalid local cover path during backup");
                    continue;
                }
            };
            let meta = match tokio::fs::metadata(&local_path).await {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    tracing::warn!(file_id = %id, path = %local_path.display(), error = %e, "stat cover file failed; continuing");
                    continue;
                }
            };
            let expected_size = meta.len();
            let remote = match remote_book_path(&cover_key) {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!(file_id = %id, cover_key = %cover_key, error = %e, "invalid remote cover path during backup");
                    continue;
                }
            };
            if let Err(e) = archive.upload_file(&local_path, &remote).await {
                tracing::warn!(file_id = %id, remote = %remote, error = %e, "cover backup upload failed; continuing");
                continue;
            }
            let stat = match archive.stat_file(&remote).await {
                Ok(s) => s,
                Err(e) => {
                    tracing::warn!(file_id = %id, remote = %remote, error = %e, "cover backup stat failed; keeping cover_backed_up_at NULL");
                    continue;
                }
            };
            match stat {
                Some(remote_size) if remote_size == expected_size => {
                    let now = now_ms();
                    if let Err(e) = sqlx::query(
                        "UPDATE book_files
                         SET cover_backed_up_at = ?1, updated_at = ?1
                         WHERE id = ?2",
                    )
                    .bind(now)
                    .bind(&id)
                    .execute(&self.pools.write)
                    .await
                    {
                        tracing::warn!(file_id = %id, error = %e, "failed to record cover_backed_up_at; continuing");
                        continue;
                    }
                    covers_backed_up += 1;
                }
                actual => {
                    tracing::warn!(
                        file_id = %id,
                        expected_size,
                        actual = ?actual,
                        "remote cover backup size mismatch; keeping cover_backed_up_at NULL"
                    );
                }
            }
        }

        Ok((books_backed_up, covers_backed_up))
    }

    async fn upload_sqlite_snapshot(&self, archive: &dyn ArchiveBackend) -> Result<(), AppError> {
        let tmp_db = std::env::temp_dir().join(format!("library-snap-{}.db", new_id()));
        let tmp_gz = tmp_db.with_extension("db.gz");
        let _db_guard = TempFileGuard::new(tmp_db.clone());
        let _gz_guard = TempFileGuard::new(tmp_gz.clone());

        // When the SQLite connection is opened with SQLITE_OPEN_MEMORY (e.g. tests),
        // an explicit `file:///...?mode=rwc` URI ensures VACUUM INTO writes to disk.
        let mut target_url = url::Url::from_file_path(&tmp_db)
            .map_err(|_| AppError::Internal("invalid temp db path for sqlite uri".into()))?;
        target_url.set_query(Some("mode=rwc"));
        sqlx::query("VACUUM INTO ?1")
            .bind(target_url.as_str())
            .execute(&self.pools.write)
            .await?;

        let db_for_gz = tmp_db.clone();
        let gz_out = tmp_gz.clone();
        tokio::task::spawn_blocking(move || -> Result<(), AppError> {
            let mut input = std::fs::File::open(&db_for_gz)
                .map_err(|e| AppError::Internal(format!("open snapshot db: {e}")))?;
            let output = std::fs::File::create(&gz_out)
                .map_err(|e| AppError::Internal(format!("create snapshot gz: {e}")))?;
            let mut encoder = GzEncoder::new(output, Compression::default());
            std::io::copy(&mut input, &mut encoder)
                .map_err(|e| AppError::Internal(format!("compress snapshot db: {e}")))?;
            let file = encoder
                .finish()
                .map_err(|e| AppError::Internal(format!("finish snapshot gz: {e}")))?;
            drop(file);
            Ok(())
        })
        .await
        .map_err(|e| AppError::Internal(format!("snapshot compress join: {e}")))??;

        let ts = format_utc_compact_ts(OffsetDateTime::now_utc());
        let remote_path = remote_db_path(&format!("library-{ts}.db.gz"))?;
        archive.upload_file(&tmp_gz, &remote_path).await?;
        archive
            .prune_older_than("db", DB_SNAPSHOT_RETENTION_DAYS)
            .await?;
        Ok(())
    }

    async fn evict_cold_books(&self, archive: &dyn ArchiveBackend) -> Result<usize, AppError> {
        let now = now_ms();
        let cutoff = now - (self.cold_evict_after_days as i64).saturating_mul(86_400_000);
        let candidates: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT id, storage_key, size_bytes
             FROM book_files
             WHERE parse_status = 'ready'
               AND storage_tier = 'local'
               AND backed_up_at IS NOT NULL
               AND last_accessed_at <= ?1",
        )
        .bind(cutoff)
        .fetch_all(&self.pools.read)
        .await?;

        let mut evicted = 0usize;
        for (file_id, storage_key, size_bytes) in candidates {
            let Ok(expected_size) = u64::try_from(size_bytes) else {
                tracing::warn!(file_id = %file_id, size_bytes, "skipping eviction for negative size");
                continue;
            };
            let remote = remote_book_path(&storage_key)?;
            let actual = archive.stat_file(&remote).await?;
            if actual != Some(expected_size) {
                tracing::warn!(
                    file_id = %file_id,
                    expected_size,
                    actual = ?actual,
                    "remote copy missing or size mismatch before eviction; clearing backed_up_at"
                );
                sqlx::query(
                    "UPDATE book_files SET backed_up_at = NULL, updated_at = ?1 WHERE id = ?2",
                )
                .bind(now_ms())
                .bind(&file_id)
                .execute(&self.pools.write)
                .await?;
                continue;
            }

            let tx_now = now_ms();
            let mut tx = self.pools.write.begin().await?;
            let res = sqlx::query(
                "UPDATE book_files
                 SET storage_tier = 'cold', updated_at = ?1
                 WHERE id = ?2
                   AND storage_tier = 'local'
                   AND backed_up_at IS NOT NULL
                   AND last_accessed_at <= ?3",
            )
            .bind(tx_now)
            .bind(&file_id)
            .bind(cutoff)
            .execute(&mut *tx)
            .await?;
            if res.rows_affected() == 1 {
                let book_id: Option<String> =
                    sqlx::query_scalar("SELECT id FROM books WHERE file_id = ?1")
                        .bind(&file_id)
                        .fetch_optional(&mut *tx)
                        .await?;
                if let Some(book_id) = book_id {
                    bump_book_sync_versions(&mut tx, &book_id, tx_now).await?;
                }
                tx.commit().await?;
                self.storage.delete(&storage_key).await?;
                evicted += 1;
            } else {
                tx.rollback().await?;
            }
        }

        Ok(evicted)
    }

    pub async fn restore_book_file(&self, file_id: &str) -> Result<(), AppError> {
        let archive = self.archive.as_ref().ok_or_else(|| {
            AppError::ServiceUnavailable("archive backend not configured".into())
        })?;
        let local = self.local_storage.as_ref().ok_or_else(|| {
            AppError::ServiceUnavailable("local storage not configured".into())
        })?;

        let row: Option<(String, i64)> =
            sqlx::query_as("SELECT storage_key, size_bytes FROM book_files WHERE id = ?1")
                .bind(file_id)
                .fetch_optional(&self.pools.read)
                .await?;
        let Some((storage_key, size_bytes)) = row else {
            return Err(AppError::NotFound("book file not found".into()));
        };

        let res: Result<(), AppError> = async {
            let expected_size = u64::try_from(size_bytes)
                .map_err(|_| AppError::ServiceUnavailable("invalid book file size".into()))?;
            let object_path = local.object_path(&storage_key)?;
            let remote_path = remote_book_path(&storage_key)?;
            if let Some(parent) = object_path.parent()
                && !parent.as_os_str().is_empty()
            {
                tokio::fs::create_dir_all(parent).await.map_err(|e| {
                    AppError::ServiceUnavailable(format!("create restore dir: {e}"))
                })?;
            }
            let file_name = object_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| AppError::Internal("invalid object path".into()))?;
            let tmp_path = object_path.with_file_name(format!("{file_name}.{}.restoring", new_id()));
            let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

            archive
                .download_file(&remote_path, &tmp_path)
                .await
                .map_err(|e| AppError::ServiceUnavailable(format!("archive download failed: {e}")))?;

            let downloaded_size = tokio::fs::metadata(&tmp_path)
                .await
                .map_err(|e| AppError::ServiceUnavailable(format!("stat restored file: {e}")))?
                .len();
            if downloaded_size != expected_size {
                return Err(AppError::ServiceUnavailable(format!(
                    "restored file size mismatch: expected {expected_size}, got {downloaded_size}"
                )));
            }

            tokio::fs::rename(&tmp_path, &object_path)
                .await
                .map_err(|e| AppError::ServiceUnavailable(format!("finalize restored file: {e}")))?;
            tmp_guard.disarm();

            let now = now_ms();
            let mut tx = self.pools.write.begin().await?;
            sqlx::query(
                "UPDATE book_files
                 SET storage_tier = 'local', last_accessed_at = ?1, restore_error = NULL, updated_at = ?1
                 WHERE id = ?2",
            )
            .bind(now)
            .bind(file_id)
            .execute(&mut *tx)
            .await?;
            let book_id: Option<String> =
                sqlx::query_scalar("SELECT id FROM books WHERE file_id = ?1")
                    .bind(file_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if let Some(book_id) = book_id {
                bump_book_sync_versions(&mut tx, &book_id, now).await?;
            }
            tx.commit().await?;
            Ok(())
        }
        .await;

        if let Err(ref e) = res {
            let err_now = now_ms();
            let err_msg = e.to_string();
            if let Err(db_err) = sqlx::query(
                "UPDATE book_files
                 SET storage_tier = 'cold', restore_error = ?1, updated_at = ?2
                 WHERE id = ?3 AND storage_tier IN ('cold', 'restoring')",
            )
            .bind(&err_msg)
            .bind(err_now)
            .bind(file_id)
            .execute(&self.pools.write)
            .await
            {
                tracing::error!(error = %db_err, file_id, "failed to persist restore_error");
            }
        }
        res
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

        let maint = self;
        let interval_secs = maint.backup_interval_hours.max(1).saturating_mul(3600);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(interval_secs));
            interval.tick().await; // skip immediate tick 0 on boot
            loop {
                interval.tick().await;
                if maint.has_archive() {
                    if let Err(e) = maint.run_maintenance().await {
                        tracing::error!(error = %e, "scheduled maintenance failed");
                    }
                } else if let Err(e) = maint.run_gc(STALE_UPLOADING_MS, ORPHAN_RETENTION_MS).await {
                    tracing::error!(error = %e, "scheduled orphan gc failed");
                }
            }
        });
    }

    pub async fn reset_stale_running(&self) -> Result<u64, AppError> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE jobs SET status = 'queued', updated_at = ?1 WHERE status = 'running'",
        )
        .bind(now)
        .execute(&self.pools.write)
        .await?;
        let tier_res = sqlx::query(
            "UPDATE book_files SET storage_tier = 'cold', updated_at = ?1 WHERE storage_tier = 'restoring'",
        )
        .bind(now)
        .execute(&self.pools.write)
        .await?;
        Ok(res.rows_affected() + tier_res.rows_affected())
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

        let (format, storage_key, existing_cover, storage_tier): (
            String,
            String,
            Option<String>,
            String,
        ) = sqlx::query_as(
            "SELECT format, storage_key, cover_key, storage_tier FROM book_files WHERE id = ?1",
        )
        .bind(&payload.file_id)
        .fetch_one(&self.pools.read)
        .await?;

        if storage_tier == "cold" {
            self.restore_book_file(&payload.file_id).await?;
        }

        let tmp_path = std::env::temp_dir().join(format!("books-parse-{}.{}", payload.file_id, format));
        let _guard = TempFileGuard::new(tmp_path.clone());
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

    pub async fn run_gc(
        &self,
        stale_uploading_ms: i64,
        orphan_retention_ms: i64,
    ) -> Result<usize, AppError> {
        let (orphans_cleaned, _) = self
            .run_gc_inner(stale_uploading_ms, orphan_retention_ms)
            .await?;
        Ok(orphans_cleaned)
    }

    async fn run_gc_inner(
        &self,
        stale_uploading_ms: i64,
        orphan_retention_ms: i64,
    ) -> Result<(usize, usize), AppError> {
        let now = now_ms();
        let uploading_cutoff = now - stale_uploading_ms;
        let orphan_cutoff = now - orphan_retention_ms;

        let targets: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT bf.id, bf.storage_key, bf.cover_key
             FROM book_files bf
             WHERE (bf.parse_status = 'uploading' AND bf.updated_at <= ?1)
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

        let trash_date = format_utc_date(OffsetDateTime::now_utc());
        let mut cleaned = 0;
        for (id, storage_key, cover_key) in targets {
            if let Some(ref archive) = self.archive {
                let src = remote_book_path(&storage_key)?;
                let dst = remote_trash_path(&trash_date, &storage_key)?;
                if let Err(e) = archive.move_to_trash(&src, &dst).await {
                    tracing::warn!(
                        file_id = %id,
                        remote = %src,
                        error = %e,
                        "failed to move orphan book to remote trash; retaining local files and db row for retry"
                    );
                    continue;
                }
                if let Some(ref ck) = cover_key {
                    let c_src = remote_book_path(ck)?;
                    let c_dst = remote_trash_path(&trash_date, ck)?;
                    if let Err(e) = archive.move_to_trash(&c_src, &c_dst).await {
                        tracing::warn!(
                            file_id = %id,
                            remote = %c_src,
                            error = %e,
                            "failed to move orphan cover to remote trash; retaining local files and db row for retry"
                        );
                        continue;
                    }
                }
            }

            let _ = self.storage.delete(&storage_key).await;
            if let Some(ref ck) = cover_key {
                let _ = self.storage.delete(ck).await;
            }

            sqlx::query("DELETE FROM book_files WHERE id = ?1")
                .bind(&id)
                .execute(&self.pools.write)
                .await?;
            cleaned += 1;
        }

        if let Some(ref archive) = self.archive {
            archive
                .prune_older_than("trash", TRASH_RETENTION_DAYS)
                .await?;
        }

        let stale_chunks_cleaned = self.storage.cleanup_stale_chunks(stale_uploading_ms).await?;
        Ok((cleaned, stale_chunks_cleaned))
    }
}
