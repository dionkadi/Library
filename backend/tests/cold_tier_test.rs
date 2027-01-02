use async_trait::async_trait;
use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use flate2::read::GzDecoder;
use http_body_util::BodyExt;
use personal_library::api::library::{library_router, LibraryApiState};
use personal_library::auth::jwt::sign_access_token;
use personal_library::db::{new_id, now_ms, DbPools};
use personal_library::error::AppError;
use personal_library::jobs::{JobRunner, MaintenanceReport};
use personal_library::library::service::LibraryService;
use personal_library::storage::archive::{remote_book_path, ArchiveBackend};
use personal_library::storage::local::LocalDiskStorage;
use personal_library::storage::Storage;
use personal_library::sync::service::SyncService;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::sync::Notify;
use tower::ServiceExt;
use zip::write::SimpleFileOptions;

#[derive(Default)]
struct MockArchiveState {
    files: HashMap<String, Vec<u8>>,
    stat_overrides: HashMap<String, Option<u64>>,
    fail_uploads: Vec<String>,
    fail_trash_src: Vec<String>,
    pruned_dirs: Vec<(String, u64)>,
    moved_to_trash: Vec<(String, String)>,
}

#[derive(Clone, Default)]
struct MockArchive {
    state: Arc<Mutex<MockArchiveState>>,
    download_count: Arc<AtomicUsize>,
    fail_download: Arc<AtomicBool>,
    gate_entered: Option<Arc<Notify>>,
    gate_release: Option<Arc<Notify>>,
    gate_once: Arc<AtomicBool>,
    download_gate_entered: Option<Arc<Notify>>,
    download_gate_release: Option<Arc<Notify>>,
    download_gate_once: Arc<AtomicBool>,
}

impl MockArchive {
    fn new() -> Self {
        Self::default()
    }

    fn with_gate() -> (Self, Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let archive = Self {
            gate_entered: Some(entered.clone()),
            gate_release: Some(release.clone()),
            gate_once: Arc::new(AtomicBool::new(true)),
            ..Self::default()
        };
        (archive, entered, release)
    }

    fn with_download_gate() -> (Self, Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let archive = Self {
            download_gate_entered: Some(entered.clone()),
            download_gate_release: Some(release.clone()),
            download_gate_once: Arc::new(AtomicBool::new(true)),
            ..Self::default()
        };
        (archive, entered, release)
    }

    fn put(&self, remote_path: &str, data: Vec<u8>) {
        self.state
            .lock()
            .unwrap()
            .files
            .insert(remote_path.to_string(), data);
    }

    fn get(&self, remote_path: &str) -> Option<Vec<u8>> {
        self.state.lock().unwrap().files.get(remote_path).cloned()
    }

    fn contains(&self, remote_path: &str) -> bool {
        self.state.lock().unwrap().files.contains_key(remote_path)
    }

    fn set_stat_override(&self, remote_path: &str, value: Option<u64>) {
        self.state
            .lock()
            .unwrap()
            .stat_overrides
            .insert(remote_path.to_string(), value);
    }

    fn fail_upload_for(&self, remote_path: &str) {
        self.state
            .lock()
            .unwrap()
            .fail_uploads
            .push(remote_path.to_string());
    }

    fn fail_trash_for(&self, src_remote_path: &str) {
        self.state
            .lock()
            .unwrap()
            .fail_trash_src
            .push(src_remote_path.to_string());
    }

    fn keys_with_prefix(&self, prefix: &str) -> Vec<String> {
        self.state
            .lock()
            .unwrap()
            .files
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect()
    }

    fn pruned_dirs(&self) -> Vec<(String, u64)> {
        self.state.lock().unwrap().pruned_dirs.clone()
    }

    fn moved_to_trash(&self) -> Vec<(String, String)> {
        self.state.lock().unwrap().moved_to_trash.clone()
    }
}

#[async_trait]
impl ArchiveBackend for MockArchive {
    async fn upload_file(&self, local_path: &Path, remote_path: &str) -> Result<(), AppError> {
        if self
            .state
            .lock()
            .unwrap()
            .fail_uploads
            .iter()
            .any(|p| p == remote_path)
        {
            return Err(AppError::Internal(format!("mock upload failure: {remote_path}")));
        }
        let bytes = tokio::fs::read(local_path)
            .await
            .map_err(|e| AppError::Internal(format!("mock read upload: {e}")))?;
        self.put(remote_path, bytes);
        Ok(())
    }

    async fn download_file(&self, remote_path: &str, dest_path: &Path) -> Result<(), AppError> {
        self.download_count.fetch_add(1, Ordering::SeqCst);
        if let (Some(entered), Some(release)) =
            (&self.download_gate_entered, &self.download_gate_release)
        {
            if self.download_gate_once.swap(false, Ordering::SeqCst) {
                entered.notify_one();
                release.notified().await;
            }
        }
        if self.fail_download.load(Ordering::SeqCst) {
            return Err(AppError::Internal("mock download failure".into()));
        }
        let bytes = self
            .get(remote_path)
            .ok_or_else(|| AppError::Internal(format!("mock missing remote: {remote_path}")))?;
        if let Some(parent) = dest_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("mock mkdir: {e}")))?;
        }
        tokio::fs::write(dest_path, bytes)
            .await
            .map_err(|e| AppError::Internal(format!("mock write dest: {e}")))?;
        Ok(())
    }

    async fn stat_file(&self, remote_path: &str) -> Result<Option<u64>, AppError> {
        let state = self.state.lock().unwrap();
        if let Some(ovr) = state.stat_overrides.get(remote_path) {
            return Ok(*ovr);
        }
        Ok(state.files.get(remote_path).map(|b| b.len() as u64))
    }

    async fn move_to_trash(
        &self,
        src_remote_path: &str,
        trash_remote_path: &str,
    ) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap();
        if state.fail_trash_src.iter().any(|p| p == src_remote_path) {
            return Err(AppError::Internal(format!(
                "mock move_to_trash failure: {src_remote_path}"
            )));
        }
        if let Some(data) = state.files.remove(src_remote_path) {
            state.files.insert(trash_remote_path.to_string(), data);
            state
                .moved_to_trash
                .push((src_remote_path.to_string(), trash_remote_path.to_string()));
        }
        Ok(())
    }

    async fn prune_older_than(
        &self,
        remote_dir: &str,
        older_than_days: u64,
    ) -> Result<(), AppError> {
        if let (Some(entered), Some(release)) = (&self.gate_entered, &self.gate_release) {
            if self.gate_once.swap(false, Ordering::SeqCst) {
                entered.notify_one();
                release.notified().await;
            }
        }
        self.state
            .lock()
            .unwrap()
            .pruned_dirs
            .push((remote_dir.to_string(), older_than_days));
        Ok(())
    }
}

fn make_epub_bytes(title: &str) -> Vec<u8> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut cursor);
    let opts = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", opts).unwrap();
    zip.write_all(
        br#"<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#,
    )
    .unwrap();
    zip.start_file("content.opf", opts).unwrap();
    zip.write_all(
        format!(
            r#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title></metadata></package>"#
        )
        .as_bytes(),
    )
    .unwrap();
    zip.finish().unwrap();
    cursor.into_inner()
}

async fn seed_user(pools: &DbPools, username: &str) -> String {
    let user_id = new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'hash', 'member', ?4, ?4)",
    )
    .bind(&user_id)
    .bind(username)
    .bind(format!("{username}@example.com"))
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    user_id
}

#[allow(clippy::too_many_arguments)]
async fn seed_book_file(
    pools: &DbPools,
    user_id: Option<&str>,
    title: &str,
    storage_key: &str,
    cover_key: Option<&str>,
    size_bytes: i64,
    parse_status: &str,
    storage_tier: &str,
    backed_up_at: Option<i64>,
    cover_backed_up_at: Option<i64>,
    last_accessed_at: i64,
    updated_at: i64,
) -> (String, Option<String>) {
    let file_id = new_id();
    let sha = format!("{}{}", new_id().replace('-', ""), new_id().replace('-', ""));
    sqlx::query(
        "INSERT INTO book_files (
            id, sha256, format, size_bytes, storage_key, cover_key, parse_status,
            storage_tier, backed_up_at, cover_backed_up_at, last_accessed_at,
            created_at, updated_at
        ) VALUES (?1, ?2, 'epub', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
    )
    .bind(&file_id)
    .bind(&sha)
    .bind(size_bytes)
    .bind(storage_key)
    .bind(cover_key)
    .bind(parse_status)
    .bind(storage_tier)
    .bind(backed_up_at)
    .bind(cover_backed_up_at)
    .bind(last_accessed_at)
    .bind(updated_at)
    .execute(&pools.write)
    .await
    .unwrap();

    let book_id = if let Some(uid) = user_id {
        let bid = new_id();
        sqlx::query(
            "INSERT INTO books (id, file_id, title, authors_json, metadata_source, created_at, updated_at)
             VALUES (?1, ?2, ?3, '[]', 'embedded', ?4, ?4)",
        )
        .bind(&bid)
        .bind(&file_id)
        .bind(title)
        .bind(updated_at)
        .execute(&pools.write)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 1)
             ON CONFLICT(user_id) DO UPDATE SET current_version = current_version + 1",
        )
        .bind(uid)
        .execute(&pools.write)
        .await
        .unwrap();
        let ver: i64 =
            sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
                .bind(uid)
                .fetch_one(&pools.read)
                .await
                .unwrap();
        sqlx::query(
            "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        )
        .bind(new_id())
        .bind(uid)
        .bind(&bid)
        .bind(ver)
        .bind(updated_at)
        .execute(&pools.write)
        .await
        .unwrap();
        Some(bid)
    } else {
        None
    };

    (file_id, book_id)
}

fn setup_runner(
    pools: DbPools,
    dir: &Path,
    archive: MockArchive,
) -> (Arc<LocalDiskStorage>, Arc<JobRunner>) {
    let local = Arc::new(LocalDiskStorage::new(
        dir.to_path_buf(),
        None,
        "test-secret-key-at-least-32-bytes".into(),
    ));
    let runner = Arc::new(JobRunner::with_archive(
        pools,
        local.clone(),
        Some(local.clone()),
        Some(Arc::new(archive)),
        24,
        14,
    ));
    (local, runner)
}

#[tokio::test]
async fn maintenance_backs_up_books_covers_and_gzip_sqlite_snapshot() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());
    assert!(jobs.has_archive());

    let user_id = seed_user(&pools, "alice").await;
    let book_bytes = make_epub_bytes("Backed Up Book");
    let cover_bytes = b"RIFFfakewebp".to_vec();
    let storage_key = "books/aa/book1.epub";
    let cover_key = "covers/f1/thumb.webp";
    local
        .put_bytes(storage_key, book_bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(cover_key, cover_bytes.clone(), "image/webp")
        .await
        .unwrap();

    let now = now_ms();
    let (file_id, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Backed Up Book",
        storage_key,
        Some(cover_key),
        book_bytes.len() as i64,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;

    let report: MaintenanceReport = jobs.run_maintenance().await.unwrap();
    assert_eq!(report.books_backed_up, 1);
    assert_eq!(report.covers_backed_up, 1);
    assert!(report.db_snapshot_uploaded);
    assert_eq!(report.books_evicted, 0);
    assert_eq!(report.orphans_cleaned, 0);
    assert_eq!(report.stale_chunks_cleaned, 0);

    assert_eq!(
        archive.get(&remote_book_path(storage_key).unwrap()),
        Some(book_bytes)
    );
    assert_eq!(
        archive.get(&remote_book_path(cover_key).unwrap()),
        Some(cover_bytes)
    );

    let db_keys = archive.keys_with_prefix("db/library-");
    assert_eq!(db_keys.len(), 1);
    assert!(db_keys[0].ends_with(".db.gz"));
    let gz_bytes = archive.get(&db_keys[0]).unwrap();
    let mut decoder = GzDecoder::new(gz_bytes.as_slice());
    let mut sqlite_bytes = Vec::new();
    decoder.read_to_end(&mut sqlite_bytes).unwrap();
    assert!(sqlite_bytes.starts_with(b"SQLite format 3\0"));

    let (backed_up_at, cover_backed_up_at): (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT backed_up_at, cover_backed_up_at FROM book_files WHERE id = ?1",
    )
    .bind(&file_id)
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert!(backed_up_at.is_some());
    assert!(cover_backed_up_at.is_some());

    assert!(archive.pruned_dirs().contains(&("db".to_string(), 30)));
    assert!(archive.pruned_dirs().contains(&("trash".to_string(), 60)));

    let snap = jobs.maintenance_snapshot();
    assert!(!snap.running);
    assert!(snap.last_run_at.is_some());
    assert!(snap.last_error.is_none());
    assert_eq!(snap.last_report, Some(report));

    let second = jobs.run_maintenance().await.unwrap();
    assert_eq!(second.books_backed_up, 0);
    assert_eq!(second.covers_backed_up, 0);
    assert!(second.db_snapshot_uploaded);
}

#[tokio::test]
async fn maintenance_evicts_idle_backed_up_books_keeping_covers_and_bumping_sync_version() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());
    let sync = SyncService::new(pools.clone());

    let user_id = seed_user(&pools, "bob").await;
    let book_bytes = make_epub_bytes("Idle Book");
    let cover_bytes = b"RIFFcover".to_vec();
    let storage_key = "books/bb/idle.epub";
    let cover_key = "covers/f2/thumb.webp";

    local
        .put_bytes(storage_key, book_bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(cover_key, cover_bytes.clone(), "image/webp")
        .await
        .unwrap();
    archive.put(&remote_book_path(storage_key).unwrap(), book_bytes.clone());
    archive.put(&remote_book_path(cover_key).unwrap(), cover_bytes.clone());

    let old = now_ms() - 15 * 86_400_000;
    let (file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "Idle Book",
        storage_key,
        Some(cover_key),
        book_bytes.len() as i64,
        "ready",
        "local",
        Some(old),
        Some(old),
        old,
        old,
    )
    .await;
    let book_id = book_id.unwrap();

    let before_ver = sync.pull(&user_id, 0).await.unwrap().sync_version;
    let report = jobs.run_maintenance().await.unwrap();
    assert_eq!(report.books_evicted, 1);

    let tier: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
        .bind(&file_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(tier, "cold");
    assert!(!local.object_path(storage_key).unwrap().exists());
    assert!(local.object_path(cover_key).unwrap().exists());

    let delta = sync.pull(&user_id, before_ver).await.unwrap();
    assert_eq!(delta.user_books.len(), 1);
    assert_eq!(delta.user_books[0].book_id, book_id);

    // Restore failure persists cold + restore_error and leaves no .restoring temp files
    archive.fail_download.store(true, Ordering::SeqCst);
    let err = jobs.restore_book_file(&file_id).await.unwrap_err();
    assert!(err.to_string().contains("mock download failure"));
    let (tier_after_fail, restore_err): (String, Option<String>) =
        sqlx::query_as("SELECT storage_tier, restore_error FROM book_files WHERE id = ?1")
            .bind(&file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(tier_after_fail, "cold");
    assert!(restore_err.unwrap().contains("mock download failure"));
    assert!(!local.object_path(storage_key).unwrap().exists());
    let parent_entries: Vec<_> =
        std::fs::read_dir(local.object_path(storage_key).unwrap().parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
    assert!(parent_entries.is_empty());

    // Restore success brings file back locally, clears restore_error, updates last_accessed_at, and bumps sync_version
    let before_restore_ver = delta.sync_version;
    archive.fail_download.store(false, Ordering::SeqCst);
    jobs.restore_book_file(&file_id).await.unwrap();
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        std::fs::read(local.object_path(storage_key).unwrap()).unwrap(),
        book_bytes
    );
    let (tier_after_restore, restore_err_after, last_accessed_after): (
        String,
        Option<String>,
        i64,
    ) = sqlx::query_as(
        "SELECT storage_tier, restore_error, last_accessed_at FROM book_files WHERE id = ?1",
    )
    .bind(&file_id)
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(tier_after_restore, "local");
    assert!(restore_err_after.is_none());
    assert!(last_accessed_after > old);

    let after_restore_delta = sync.pull(&user_id, before_restore_ver).await.unwrap();
    assert_eq!(after_restore_delta.user_books.len(), 1);
    assert_eq!(after_restore_delta.user_books[0].book_id, book_id);
}

#[tokio::test]
async fn maintenance_never_evicts_unbacked_or_remote_mismatched_books() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "carol").await;
    let old = now_ms() - 15 * 86_400_000;
    let bytes = b"important-book-bytes".to_vec();

    // Case A: backed_up_at set, but remote file is completely missing
    let key_missing = "books/cc/missing-remote.epub";
    local
        .put_bytes(key_missing, bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    let (id_missing, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Missing Remote",
        key_missing,
        None,
        bytes.len() as i64,
        "ready",
        "local",
        Some(old),
        None,
        old,
        old,
    )
    .await;

    // Case B: backed_up_at set, remote file exists with mismatched size
    let key_mismatch = "books/cc/size-mismatch.epub";
    local
        .put_bytes(key_mismatch, bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    archive.put(&remote_book_path(key_mismatch).unwrap(), b"short".to_vec());
    let (id_mismatch, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Mismatch Remote",
        key_mismatch,
        None,
        bytes.len() as i64,
        "ready",
        "local",
        Some(old),
        None,
        old,
        old,
    )
    .await;

    // Case C: unbacked pending book (not ready, so backup skips it too)
    let key_unbacked = "books/cc/unbacked.epub";
    local
        .put_bytes(key_unbacked, bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    let (id_unbacked, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Unbacked Book",
        key_unbacked,
        None,
        bytes.len() as i64,
        "pending",
        "local",
        None,
        None,
        old,
        old,
    )
    .await;

    // Case D: backup stat mismatch after upload must keep backed_up_at NULL and never evict
    let key_bad_backup = "books/cc/bad-backup.epub";
    local
        .put_bytes(key_bad_backup, bytes.clone(), "application/epub+zip")
        .await
        .unwrap();
    archive.set_stat_override(
        &remote_book_path(key_bad_backup).unwrap(),
        Some(1),
    );
    let (id_bad_backup, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Bad Backup",
        key_bad_backup,
        None,
        bytes.len() as i64,
        "ready",
        "local",
        None,
        None,
        old,
        old,
    )
    .await;

    let report = jobs.run_maintenance().await.unwrap();
    assert_eq!(report.books_evicted, 0);
    assert_eq!(report.books_backed_up, 0);

    for (id, key) in [
        (&id_missing, key_missing),
        (&id_mismatch, key_mismatch),
        (&id_unbacked, key_unbacked),
        (&id_bad_backup, key_bad_backup),
    ] {
        let (tier, backed_up_at): (String, Option<i64>) =
            sqlx::query_as("SELECT storage_tier, backed_up_at FROM book_files WHERE id = ?1")
                .bind(id)
                .fetch_one(&pools.read)
                .await
                .unwrap();
        assert_eq!(tier, "local", "expected {key} to stay local");
        assert!(backed_up_at.is_none(), "expected {key} backed_up_at to be NULL");
        assert!(local.object_path(key).unwrap().exists());
    }
}

#[tokio::test]
async fn reset_stale_running_recovers_stuck_restoring_books_to_cold() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (_local, jobs) = setup_runner(pools.clone(), dir.path(), archive);

    let now = now_ms();
    let job_id = new_id();
    sqlx::query(
        "INSERT INTO jobs (id, job_type, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
         VALUES (?1, 'parse_book', '{}', 'running', 1, 3, ?2, ?2, ?2)",
    )
    .bind(&job_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let (restoring_id, _) = seed_book_file(
        &pools,
        None,
        "Restoring",
        "books/dd/restoring.epub",
        None,
        10,
        "ready",
        "restoring",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    let (local_id, _) = seed_book_file(
        &pools,
        None,
        "Local",
        "books/dd/local.epub",
        None,
        10,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;
    let (cold_id, _) = seed_book_file(
        &pools,
        None,
        "Cold",
        "books/dd/cold.epub",
        None,
        10,
        "ready",
        "cold",
        Some(now),
        None,
        now,
        now,
    )
    .await;

    let reset = jobs.reset_stale_running().await.unwrap();
    assert_eq!(reset, 2);

    let job_status: String = sqlx::query_scalar("SELECT status FROM jobs WHERE id = ?1")
        .bind(&job_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(job_status, "queued");

    for (id, expected) in [
        (&restoring_id, "cold"),
        (&local_id, "local"),
        (&cold_id, "cold"),
    ] {
        let tier: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
            .bind(id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
        assert_eq!(tier, expected);
    }
}

#[tokio::test]
async fn orphan_gc_moves_remote_files_to_trash() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "dave").await;
    let now = now_ms();
    let old = now - 31 * 86_400_000;

    let orphan_key = "books/ee/orphan.epub";
    let orphan_cover = "covers/orphan/thumb.webp";
    local
        .put_bytes(orphan_key, b"orphan-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(orphan_cover, b"orphan-cover".to_vec(), "image/webp")
        .await
        .unwrap();
    archive.put(&remote_book_path(orphan_key).unwrap(), b"orphan-book".to_vec());
    archive.put(
        &remote_book_path(orphan_cover).unwrap(),
        b"orphan-cover".to_vec(),
    );
    let (orphan_id, _) = seed_book_file(
        &pools,
        None,
        "Orphan",
        orphan_key,
        Some(orphan_cover),
        11,
        "ready",
        "cold",
        Some(old),
        Some(old),
        old,
        old,
    )
    .await;

    let live_key = "books/ee/live.epub";
    let live_cover = "covers/live/thumb.webp";
    local
        .put_bytes(live_key, b"live-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(live_cover, b"live-cover".to_vec(), "image/webp")
        .await
        .unwrap();
    archive.put(&remote_book_path(live_key).unwrap(), b"live-book".to_vec());
    archive.put(&remote_book_path(live_cover).unwrap(), b"live-cover".to_vec());
    let (live_id, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Live",
        live_key,
        Some(live_cover),
        9,
        "ready",
        "local",
        Some(now),
        Some(now),
        now,
        now,
    )
    .await;

    // Seed one stale chunk part file and one fresh chunk part file
    let stale_part = local.part_path("books/ee/stale.epub", "up-old").unwrap();
    let fresh_part = local.part_path("books/ee/fresh.epub", "up-new").unwrap();
    std::fs::create_dir_all(stale_part.parent().unwrap()).unwrap();
    std::fs::write(&stale_part, b"old-chunk").unwrap();
    std::fs::write(&fresh_part, b"new-chunk").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&stale_part)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(25 * 3600))
        .unwrap();

    let report = jobs.run_maintenance().await.unwrap();
    assert_eq!(report.orphans_cleaned, 1);
    assert_eq!(report.stale_chunks_cleaned, 1);

    let orphan_exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM book_files WHERE id = ?1")
            .bind(&orphan_id)
            .fetch_optional(&pools.read)
            .await
            .unwrap();
    assert!(orphan_exists.is_none());
    assert!(!local.object_path(orphan_key).unwrap().exists());
    assert!(!local.object_path(orphan_cover).unwrap().exists());
    assert!(!archive.contains(&remote_book_path(orphan_key).unwrap()));
    assert!(!archive.contains(&remote_book_path(orphan_cover).unwrap()));

    let moved = archive.moved_to_trash();
    assert_eq!(moved.len(), 2);
    assert!(moved
        .iter()
        .any(|(src, dst)| src == "books/books/ee/orphan.epub"
            && dst.starts_with("trash/")
            && dst.ends_with("/books/ee/orphan.epub")));
    assert!(moved
        .iter()
        .any(|(src, dst)| src == "books/covers/orphan/thumb.webp"
            && dst.starts_with("trash/")
            && dst.ends_with("/covers/orphan/thumb.webp")));
    assert!(archive.pruned_dirs().contains(&("trash".to_string(), 60)));

    let live_exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM book_files WHERE id = ?1")
            .bind(&live_id)
            .fetch_optional(&pools.read)
            .await
            .unwrap();
    assert!(live_exists.is_some());
    assert!(local.object_path(live_key).unwrap().exists());
    assert!(archive.contains(&remote_book_path(live_key).unwrap()));

    assert!(!stale_part.exists());
    assert!(fresh_part.exists());
}

#[tokio::test]
async fn execute_parse_job_restores_cold_book_before_parsing() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "eve").await;
    let epub = make_epub_bytes("Restored Before Parse");
    let storage_key = "books/ff/cold-parse.epub";
    // Store ONLY in remote archive, not on local disk
    archive.put(&remote_book_path(storage_key).unwrap(), epub.clone());

    let now = now_ms();
    let (file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "Placeholder",
        storage_key,
        None,
        epub.len() as i64,
        "pending",
        "cold",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    let book_id = book_id.unwrap();

    jobs.enqueue_parse(&file_id, "Fallback").await.unwrap();
    assert!(jobs.run_once().await.unwrap());

    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);
    assert!(local.object_path(storage_key).unwrap().exists());

    let (parse_status, storage_tier): (String, String) =
        sqlx::query_as("SELECT parse_status, storage_tier FROM book_files WHERE id = ?1")
            .bind(&file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(parse_status, "ready");
    assert_eq!(storage_tier, "local");

    let title: String = sqlx::query_scalar("SELECT title FROM books WHERE id = ?1")
        .bind(&book_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(title, "Restored Before Parse");
}

#[tokio::test]
async fn trigger_maintenance_async_rejects_concurrent_run_with_conflict() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (archive, entered, release) = MockArchive::with_gate();
    let (_local, jobs) = setup_runner(pools, dir.path(), archive);

    jobs.clone().trigger_maintenance_async().unwrap();
    tokio::time::timeout(Duration::from_secs(5), entered.notified())
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for maintenance gate: {:?}", jobs.maintenance_snapshot()));
    assert!(jobs.maintenance_snapshot().running);

    let err = jobs.clone().trigger_maintenance_async().unwrap_err();
    assert!(matches!(err, AppError::Conflict(_)));

    release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        while jobs.maintenance_snapshot().running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let snap = jobs.maintenance_snapshot();
    assert!(!snap.running);
    assert!(snap.last_report.is_some());
    assert!(snap.last_error.is_none());
}

#[tokio::test]
async fn orphan_gc_retains_local_files_and_db_row_when_move_to_trash_fails() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());

    let now = now_ms();
    let old = now - 31 * 86_400_000;
    let orphan_key = "books/ee/trash-fail.epub";
    let orphan_cover = "covers/trash-fail/thumb.webp";

    local
        .put_bytes(orphan_key, b"keep-local-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(orphan_cover, b"keep-local-cover".to_vec(), "image/webp")
        .await
        .unwrap();
    archive.put(
        &remote_book_path(orphan_key).unwrap(),
        b"keep-local-book".to_vec(),
    );
    archive.put(
        &remote_book_path(orphan_cover).unwrap(),
        b"keep-local-cover".to_vec(),
    );
    archive.fail_trash_for(&remote_book_path(orphan_key).unwrap());

    let (orphan_id, _) = seed_book_file(
        &pools,
        None,
        "Trash Fail",
        orphan_key,
        Some(orphan_cover),
        15,
        "ready",
        "cold",
        Some(old),
        Some(old),
        old,
        old,
    )
    .await;

    let cleaned = jobs.run_gc(24 * 3600 * 1000, 30 * 86_400_000).await.unwrap();
    assert_eq!(cleaned, 0);

    let still_exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM book_files WHERE id = ?1")
            .bind(&orphan_id)
            .fetch_optional(&pools.read)
            .await
            .unwrap();
    assert!(still_exists.is_some());
    assert!(local.object_path(orphan_key).unwrap().exists());
    assert!(local.object_path(orphan_cover).unwrap().exists());
    assert!(archive.contains(&remote_book_path(orphan_key).unwrap()));
    assert!(archive.contains(&remote_book_path(orphan_cover).unwrap()));
}

#[tokio::test]
async fn maintenance_isolates_single_book_backup_failure() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, jobs) = setup_runner(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "frank").await;
    let now = now_ms();
    let old = now - 15 * 86_400_000;

    // Book A fails upload, cover A fails upload
    let fail_key = "books/fa/fail-upload.epub";
    let fail_cover = "covers/fail-upload/thumb.webp";
    local
        .put_bytes(fail_key, b"fail-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(fail_cover, b"fail-cover".to_vec(), "image/webp")
        .await
        .unwrap();
    archive.fail_upload_for(&remote_book_path(fail_key).unwrap());
    archive.fail_upload_for(&remote_book_path(fail_cover).unwrap());
    let (fail_id, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Fail Book",
        fail_key,
        Some(fail_cover),
        9,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;

    // Book B and cover B succeed
    let ok_key = "books/fb/ok-upload.epub";
    let ok_cover = "covers/ok-upload/thumb.webp";
    local
        .put_bytes(ok_key, b"ok-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    local
        .put_bytes(ok_cover, b"ok-cover".to_vec(), "image/webp")
        .await
        .unwrap();
    let (ok_id, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "OK Book",
        ok_key,
        Some(ok_cover),
        7,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;

    // Book C is already backed up and idle -> should still be evicted
    let evict_key = "books/fc/evict-me.epub";
    local
        .put_bytes(evict_key, b"evict-book".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    archive.put(&remote_book_path(evict_key).unwrap(), b"evict-book".to_vec());
    let (evict_id, _) = seed_book_file(
        &pools,
        Some(&user_id),
        "Evict Book",
        evict_key,
        None,
        10,
        "ready",
        "local",
        Some(old),
        None,
        old,
        old,
    )
    .await;

    let report = jobs.run_maintenance().await.unwrap();
    assert_eq!(report.books_backed_up, 1);
    assert_eq!(report.covers_backed_up, 1);
    assert!(report.db_snapshot_uploaded);
    assert_eq!(report.books_evicted, 1);

    let (fail_backed, fail_cover_backed, fail_tier): (Option<i64>, Option<i64>, String) =
        sqlx::query_as(
            "SELECT backed_up_at, cover_backed_up_at, storage_tier FROM book_files WHERE id = ?1",
        )
        .bind(&fail_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert!(fail_backed.is_none());
    assert!(fail_cover_backed.is_none());
    assert_eq!(fail_tier, "local");
    assert!(local.object_path(fail_key).unwrap().exists());

    let (ok_backed, ok_cover_backed): (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT backed_up_at, cover_backed_up_at FROM book_files WHERE id = ?1",
    )
    .bind(&ok_id)
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert!(ok_backed.is_some());
    assert!(ok_cover_backed.is_some());

    let evict_tier: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
        .bind(&evict_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(evict_tier, "cold");
    assert!(!local.object_path(evict_key).unwrap().exists());
}

#[tokio::test]
async fn restore_failure_does_not_clobber_local_tier() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    archive.fail_download.store(true, Ordering::SeqCst);
    let (_local, jobs) = setup_runner(pools.clone(), dir.path(), archive);

    let now = now_ms();
    let (file_id, _) = seed_book_file(
        &pools,
        None,
        "Already Local",
        "books/fd/already-local.epub",
        None,
        12,
        "ready",
        "local",
        Some(now),
        None,
        now,
        now,
    )
    .await;

    assert!(jobs.restore_book_file(&file_id).await.is_err());

    let (tier, restore_err): (String, Option<String>) =
        sqlx::query_as("SELECT storage_tier, restore_error FROM book_files WHERE id = ?1")
            .bind(&file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(tier, "local");
    assert!(restore_err.is_none());
}

const TEST_JWT_SECRET: &str = "test-jwt-secret-at-least-32-chars-long";

fn setup_http_app(
    pools: DbPools,
    dir: &Path,
    archive: MockArchive,
) -> (Arc<LocalDiskStorage>, Arc<JobRunner>, axum::Router) {
    let (local, jobs) = setup_runner(pools.clone(), dir, archive);
    let lib = Arc::new(
        LibraryService::new(
            pools,
            local.clone(),
            jobs.clone(),
            200 * 1024 * 1024,
            500 * 1024 * 1024,
        )
        .with_storage_info("local", "rclone", 14),
    );
    let app = library_router(Arc::new(LibraryApiState {
        library: lib,
        jwt_secret: TEST_JWT_SECRET.to_string(),
    }));
    (local, jobs, app)
}

async fn response_json(resp: axum::response::Response) -> Value {
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&body).unwrap()
}

#[tokio::test]
async fn cold_book_file_url_returns_202_singleflight_restores_and_poll_returns_200() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (archive, entered, release) = MockArchive::with_download_gate();
    let (local, _jobs, app) = setup_http_app(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "grace").await;
    let token = sign_access_token(&user_id, "member", TEST_JWT_SECRET).unwrap();
    let epub = make_epub_bytes("Cold HTTP Book");
    let storage_key = "books/aa/cold-http.epub";
    archive.put(&remote_book_path(storage_key).unwrap(), epub.clone());

    let old = now_ms() - 10 * 86_400_000;
    let (file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "Cold HTTP Book",
        storage_key,
        None,
        epub.len() as i64,
        "ready",
        "cold",
        Some(old),
        None,
        old,
        old,
    )
    .await;
    let book_id = book_id.unwrap();

    let req1 = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/books/{book_id}/file-url"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let req2 = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/books/{book_id}/file-url"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();

    let (r1, r2) = tokio::join!(app.clone().oneshot(req1), app.clone().oneshot(req2));
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    assert_eq!(r1.status(), StatusCode::ACCEPTED);
    assert_eq!(r2.status(), StatusCode::ACCEPTED);
    assert_eq!(r1.headers().get(header::RETRY_AFTER).unwrap(), "2");
    assert_eq!(r2.headers().get(header::RETRY_AFTER).unwrap(), "2");

    let j1 = response_json(r1).await;
    let j2 = response_json(r2).await;
    assert_eq!(j1["status"], "restoring");
    assert_eq!(j1["retry_after_ms"], 2000);
    assert_eq!(j2["status"], "restoring");
    assert_eq!(j2["retry_after_ms"], 2000);

    tokio::time::timeout(Duration::from_secs(5), entered.notified())
        .await
        .expect("restore download should start");
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);

    let tier_mid: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
        .bind(&file_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(tier_mid, "restoring");

    // Polling while in-flight keeps returning 202 without spawning another download
    let poll_mid = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url?poll=1"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(poll_mid.status(), StatusCode::ACCEPTED);
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);

    release.notify_one();

    // Wait for background restore to finish and flip DB to local
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let tier: String =
                sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
                    .bind(&file_id)
                    .fetch_one(&pools.read)
                    .await
                    .unwrap();
            if tier == "local" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("restore should complete and mark file local");

    let poll_done = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url?poll=1"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(poll_done.status(), StatusCode::OK);
    let body = response_json(poll_done).await;
    assert!(body["url"].as_str().is_some_and(|u| !u.is_empty()));
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        std::fs::read(local.object_path(storage_key).unwrap()).unwrap(),
        epub
    );
    let last_accessed: i64 =
        sqlx::query_scalar("SELECT last_accessed_at FROM book_files WHERE id = ?1")
            .bind(&file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert!(last_accessed > old);
}

#[tokio::test]
async fn cold_book_restore_failure_returns_503_on_poll_and_allows_manual_retry() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    archive.fail_download.store(true, Ordering::SeqCst);
    let (local, _jobs, app) = setup_http_app(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "heidi").await;
    let token = sign_access_token(&user_id, "member", TEST_JWT_SECRET).unwrap();
    let epub = make_epub_bytes("Flaky Restore Book");
    let storage_key = "books/ab/flaky-restore.epub";
    archive.put(&remote_book_path(storage_key).unwrap(), epub.clone());

    let now = now_ms();
    let (file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "Flaky Restore Book",
        storage_key,
        None,
        epub.len() as i64,
        "ready",
        "cold",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    let book_id = book_id.unwrap();

    // First request starts restore, which fails
    let first = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let err: Option<String> =
                sqlx::query_scalar("SELECT restore_error FROM book_files WHERE id = ?1")
                    .bind(&file_id)
                    .fetch_one(&pools.read)
                    .await
                    .unwrap();
            if err.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("restore_error should be persisted");
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);

    // Poll must surface 503 RESTORE_FAILED without triggering another download
    let poll_fail = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url?poll=1"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(poll_fail.status(), StatusCode::SERVICE_UNAVAILABLE);
    let err_body = response_json(poll_fail).await;
    assert_eq!(err_body["code"], "RESTORE_FAILED");
    assert!(err_body["message"]
        .as_str()
        .is_some_and(|m| m.contains("mock download failure")));
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 1);

    // Fresh non-poll request triggers manual retry and succeeds
    archive.fail_download.store(false, Ordering::SeqCst);
    let retry = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(retry.status(), StatusCode::ACCEPTED);

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let tier: String =
                sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
                    .bind(&file_id)
                    .fetch_one(&pools.read)
                    .await
                    .unwrap();
            if tier == "local" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("manual retry should restore book to local");

    let poll_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url?poll=1"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(poll_ok.status(), StatusCode::OK);
    assert_eq!(archive.download_count.load(Ordering::SeqCst), 2);
    assert!(local.object_path(storage_key).unwrap().exists());
}

#[tokio::test]
async fn missing_local_file_with_backup_self_heals_via_restore() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let archive = MockArchive::new();
    let (local, _jobs, app) = setup_http_app(pools.clone(), dir.path(), archive.clone());

    let user_id = seed_user(&pools, "ivan").await;
    let token = sign_access_token(&user_id, "member", TEST_JWT_SECRET).unwrap();
    let epub = make_epub_bytes("Self Healing Book");
    let storage_key = "books/ac/self-heal.epub";
    // DB says 'local', backed_up_at IS NOT NULL, file deleted from local disk
    archive.put(&remote_book_path(storage_key).unwrap(), epub.clone());

    let now = now_ms();
    let (file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "Self Healing Book",
        storage_key,
        None,
        epub.len() as i64,
        "ready",
        "local",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    let book_id = book_id.unwrap();
    assert!(!local.object_path(storage_key).unwrap().exists());

    // Stream endpoint triggers restore with 202 + Retry-After: 2
    let first = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    assert_eq!(first.headers().get(header::RETRY_AFTER).unwrap(), "2");
    let body = response_json(first).await;
    assert_eq!(body["status"], "restoring");
    assert_eq!(body["retry_after_ms"], 2000);

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if local.object_path(storage_key).unwrap().exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("self-healing restore should recreate local file");

    let stream_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file?poll=1"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_ok.status(), StatusCode::OK);
    let streamed_bytes = stream_ok.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(streamed_bytes.as_ref(), epub.as_slice());

    let tier: String = sqlx::query_scalar("SELECT storage_tier FROM book_files WHERE id = ?1")
        .bind(&file_id)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(tier, "local");
}

#[tokio::test]
async fn admin_storage_status_and_maintenance_endpoints_enforce_admin_role() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (archive, entered, release) = MockArchive::with_gate();
    let (_local, jobs, app) = setup_http_app(pools.clone(), dir.path(), archive);

    let member_id = seed_user(&pools, "judy").await;
    let admin_id = new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
         VALUES (?1, 'admin', 'admin@example.com', 'hash', 'admin', ?2, ?2)",
    )
    .bind(&admin_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let member_token = sign_access_token(&member_id, "member", TEST_JWT_SECRET).unwrap();
    let admin_token = sign_access_token(&admin_id, "admin", TEST_JWT_SECRET).unwrap();

    // Seed 1 local backed up (100 bytes), 1 local unbacked (250 bytes), 1 cold backed up (400 bytes), 1 restoring backed up (500 bytes)
    seed_book_file(
        &pools,
        None,
        "Local Backed",
        "books/01/a.epub",
        None,
        100,
        "ready",
        "local",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    seed_book_file(
        &pools,
        None,
        "Local Unbacked",
        "books/02/b.epub",
        None,
        250,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;
    seed_book_file(
        &pools,
        None,
        "Cold Book",
        "books/03/c.epub",
        None,
        400,
        "ready",
        "cold",
        Some(now),
        None,
        now,
        now,
    )
    .await;
    seed_book_file(
        &pools,
        None,
        "Restoring Book",
        "books/04/d.epub",
        None,
        500,
        "ready",
        "restoring",
        Some(now),
        None,
        now,
        now,
    )
    .await;

    // Member is rejected on both endpoints
    let member_status = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/admin/storage/status")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(member_status.status(), StatusCode::FORBIDDEN);

    let member_maint = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/admin/storage/maintenance")
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(member_maint.status(), StatusCode::FORBIDDEN);

    // Admin gets status JSON
    let admin_status = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/admin/storage/status")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(admin_status.status(), StatusCode::OK);
    let body = response_json(admin_status).await;
    assert_eq!(body["storage_backend"], "local");
    assert_eq!(body["archive_backend"], "rclone");
    assert_eq!(body["cold_evict_after_days"], 14);
    assert_eq!(body["local_book_count"], 2);
    assert_eq!(body["cold_book_count"], 1);
    assert_eq!(body["restoring_book_count"], 1);
    assert_eq!(body["unbacked_book_count"], 1);
    assert_eq!(body["local_bytes"], 350);
    assert_eq!(body["maintenance_running"], false);

    // Admin triggers maintenance -> 202 Accepted; concurrent trigger -> 409 Conflict
    let maint_start = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/admin/storage/maintenance")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(maint_start.status(), StatusCode::ACCEPTED);

    tokio::time::timeout(Duration::from_secs(5), entered.notified())
        .await
        .expect("maintenance should enter prune gate");

    let maint_conflict = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/admin/storage/maintenance")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(maint_conflict.status(), StatusCode::CONFLICT);

    release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        while jobs.maintenance_snapshot().running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("maintenance should finish");
}

struct HeadCountingStorage {
    inner: Arc<LocalDiskStorage>,
    head_calls: Arc<AtomicUsize>,
}

#[async_trait]
impl Storage for HeadCountingStorage {
    async fn presign_put(
        &self,
        key: &str,
        content_type: &str,
        size_bytes: u64,
        ttl: Duration,
    ) -> Result<personal_library::storage::PresignedUrl, AppError> {
        self.inner
            .presign_put(key, content_type, size_bytes, ttl)
            .await
    }

    async fn presign_get(
        &self,
        key: &str,
        ttl: Duration,
        download_filename: Option<&str>,
    ) -> Result<personal_library::storage::PresignedUrl, AppError> {
        self.inner.presign_get(key, ttl, download_filename).await
    }

    async fn head(&self, key: &str) -> Result<Option<personal_library::storage::ObjectMeta>, AppError> {
        self.head_calls.fetch_add(1, Ordering::SeqCst);
        self.inner.head(key).await
    }

    async fn put_bytes(&self, key: &str, data: Vec<u8>, content_type: &str) -> Result<(), AppError> {
        self.inner.put_bytes(key, data, content_type).await
    }

    async fn download_to_file(&self, key: &str, dest: &Path) -> Result<(), AppError> {
        self.inner.download_to_file(key, dest).await
    }

    async fn open_stream(
        &self,
        key: &str,
        range: Option<&str>,
    ) -> Result<personal_library::storage::StreamedObject, AppError> {
        self.inner.open_stream(key, range).await
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        self.inner.delete(key).await
    }
}

#[tokio::test]
async fn file_url_and_stream_skip_storage_head_when_no_local_storage() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        None,
        "test-secret-key-at-least-32-bytes".into(),
    ));
    let head_calls = Arc::new(AtomicUsize::new(0));
    let storage: Arc<dyn Storage> = Arc::new(HeadCountingStorage {
        inner: local.clone(),
        head_calls: head_calls.clone(),
    });
    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    assert!(!jobs.has_local_storage());

    let lib = Arc::new(
        LibraryService::new(
            pools.clone(),
            storage.clone(),
            jobs,
            200 * 1024 * 1024,
            500 * 1024 * 1024,
        )
        .with_storage_info("r2", "none", 14),
    );
    let app = library_router(Arc::new(LibraryApiState {
        library: lib,
        jwt_secret: TEST_JWT_SECRET.to_string(),
    }));

    let user_id = seed_user(&pools, "kate").await;
    let token = sign_access_token(&user_id, "member", TEST_JWT_SECRET).unwrap();
    let epub = make_epub_bytes("R2 Mode Book");
    let storage_key = "books/r2/no-head.epub";
    local
        .put_bytes(storage_key, epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    let now = now_ms();
    let (_file_id, book_id) = seed_book_file(
        &pools,
        Some(&user_id),
        "R2 Mode Book",
        storage_key,
        None,
        epub.len() as i64,
        "ready",
        "local",
        None,
        None,
        now,
        now,
    )
    .await;
    let book_id = book_id.unwrap();

    let url_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file-url"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(url_resp.status(), StatusCode::OK);

    let stream_resp = app
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_resp.status(), StatusCode::OK);
    let streamed = stream_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(streamed.as_ref(), epub.as_slice());

    assert_eq!(head_calls.load(Ordering::SeqCst), 0);
}
