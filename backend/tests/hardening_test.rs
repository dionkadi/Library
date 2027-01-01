use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use http_body_util::BodyExt;
use personal_library::api::middleware::RateLimiter;
use personal_library::api::storage::local_storage_router;
use personal_library::auth::service::AuthService;
use personal_library::db::{new_id, now_ms, DbPools};
use personal_library::jobs::JobRunner;
use personal_library::library::service::{LibraryService, UploadInitInput};
use personal_library::storage::{local::LocalDiskStorage, Storage};
use personal_library::sync::service::SyncService;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;
use zip::write::SimpleFileOptions;

fn make_epub_bytes(title: &str) -> Vec<u8> {
    let mut cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut cursor);
    let opts = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", opts).unwrap();
    zip.write_all(br#"<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#).unwrap();
    zip.start_file("content.opf", opts).unwrap();
    zip.write_all(format!(r#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title></metadata></package>"#).as_bytes()).unwrap();
    zip.finish().unwrap();
    cursor.into_inner()
}

#[tokio::test]
async fn parse_completion_and_shared_metadata_update_bump_sync_for_owners() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("boot".into()),
    );
    let admin = auth.bootstrap_admin("boot", "admin", "a@e.com", "Password123!").await.unwrap();
    let inv = auth.create_invitation(&admin.id, "member", 24).await.unwrap();
    let alice = auth.register_with_invite(&inv, "alice", "alice@e.com", "Password123!").await.unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    );
    let sync = SyncService::new(pools.clone());

    let epub = make_epub_bytes("Real Parsed Title");
    let sha = hex::encode(Sha256::digest(&epub));
    let init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: sha.clone(),
                format: "epub".into(),
                size_bytes: epub.len() as u64,
                filename: "draft.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    let storage_key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage
        .put_bytes(&storage_key, epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    let book_id = lib.upload_complete(&admin.id, &init.file_id, "draft.epub").await.unwrap();

    // Cursor captured right after upload_complete (parse still pending)
    let before_parse = sync.pull(&admin.id, 0).await.unwrap();
    let before_ver = before_parse.sync_version;
    assert_eq!(before_parse.user_books[0].parse_status, "pending");

    // Parse worker finishes -> must bump sync_version so delta pull sees ready + real title
    assert!(jobs.run_once().await.unwrap());
    let delta = sync.pull(&admin.id, before_ver).await.unwrap();
    assert_eq!(delta.user_books.len(), 1);
    assert_eq!(delta.user_books[0].parse_status, "ready");
    assert_eq!(delta.user_books[0].title, "Real Parsed Title");

    // Second user joins via SHA-256 dedup
    let dedup = lib
        .upload_init(
            &alice.id,
            UploadInitInput {
                sha256: sha.clone(),
                format: "epub".into(),
                size_bytes: epub.len() as u64,
                filename: "copy.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    assert!(dedup.deduplicated);

    let alice_ver_before = sync.pull(&alice.id, 0).await.unwrap().sync_version;

    // Admin edits shared metadata -> both owners get bumped and see new title
    lib.update_book(
        &admin.id,
        "admin",
        &book_id,
        None,
        None,
        Some("Edited Shared Title".into()),
        None,
    )
    .await
    .unwrap();

    let admin_delta = sync.pull(&admin.id, before_ver).await.unwrap();
    assert!(admin_delta
        .user_books
        .iter()
        .any(|b| b.book_id == book_id && b.title == "Edited Shared Title"));
    let alice_delta = sync.pull(&alice.id, alice_ver_before).await.unwrap();
    assert_eq!(alice_delta.user_books.len(), 1);
    assert_eq!(alice_delta.user_books[0].title, "Edited Shared Title");
}

#[tokio::test]
async fn stale_running_jobs_are_reset_to_queued() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let jobs = JobRunner::new(pools.clone(), storage);
    let now = now_ms();
    sqlx::query(
        "INSERT INTO jobs (id, job_type, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
         VALUES (?1, 'parse_book', '{}', 'running', 1, 3, ?2, ?2, ?2)",
    )
    .bind(new_id())
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let reset = jobs.reset_stale_running().await.unwrap();
    assert_eq!(reset, 1);
    let status: String = sqlx::query_scalar("SELECT status FROM jobs LIMIT 1")
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(status, "queued");
}

#[tokio::test]
async fn local_storage_full_get_streams_entire_object() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let app = local_storage_router(local.clone());

    let payload = vec![b'x'; 200 * 1024];
    local
        .put_bytes("books/ab/big.pdf", payload.clone(), "application/pdf")
        .await
        .unwrap();
    let signed = local
        .presign_get("books/ab/big.pdf", Duration::from_secs(60), None)
        .await
        .unwrap();
    let path = signed.url.strip_prefix("http://test.local").unwrap();

    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(path)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::CONTENT_LENGTH).unwrap(),
        &payload.len().to_string()
    );
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.len(), payload.len());
    assert_eq!(&body[..], &payload[..]);
}

#[test]
fn rate_limiter_prunes_expired_buckets() {
    let limiter = RateLimiter::new(2, Duration::from_millis(30));
    assert!(limiter.check("1.2.3.4").is_ok());
    assert!(limiter.check("5.6.7.8").is_ok());
    assert_eq!(limiter.active_keys(), 2);
    std::thread::sleep(Duration::from_millis(40));
    // Trigger cleanup by checking a fresh key after the window elapsed
    assert!(limiter.check("9.9.9.9").is_ok());
    assert_eq!(limiter.active_keys(), 1);
}

#[test]
fn compression_predicate_skips_partial_and_binary_book_types() {
    use personal_library::api::middleware::compression_predicate;
    use tower_http::compression::predicate::Predicate;

    let pred = compression_predicate();
    let payload = "0123456789012345678901234567890123456789";

    let mut partial = axum::http::Response::new(payload.to_string());
    *partial.status_mut() = StatusCode::PARTIAL_CONTENT;
    partial
        .headers_mut()
        .insert(header::CONTENT_TYPE, "application/pdf".parse().unwrap());
    assert!(!pred.should_compress(&partial));

    let mut epub = axum::http::Response::new(payload.to_string());
    epub.headers_mut()
        .insert(header::CONTENT_TYPE, "application/epub+zip".parse().unwrap());
    assert!(!pred.should_compress(&epub));

    let mut webp = axum::http::Response::new(payload.to_string());
    webp.headers_mut()
        .insert(header::CONTENT_TYPE, "image/webp".parse().unwrap());
    assert!(!pred.should_compress(&webp));

    let mut png = axum::http::Response::new(payload.to_string());
    png.headers_mut()
        .insert(header::CONTENT_TYPE, "image/png".parse().unwrap());
    assert!(!pred.should_compress(&png));

    let mut json = axum::http::Response::new(payload.to_string());
    json.headers_mut()
        .insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
    assert!(pred.should_compress(&json));
}

#[tokio::test]
async fn authenticated_book_file_endpoint_streams_full_and_range() {
    use personal_library::api::library::{library_router, LibraryApiState};

    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let jwt_secret = "jwt-secret-key-with-at-least-32-chars".to_string();
    let auth = AuthService::new(pools.clone(), jwt_secret.clone(), Some("boot".into()));
    let admin = auth
        .bootstrap_admin("boot", "admin", "a@e.com", "Password123!")
        .await
        .unwrap();
    let login = auth
        .login("admin", "Password123!", "dev-1", "iPhone Safari")
        .await
        .unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = Arc::new(LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    ));

    let epub = make_epub_bytes("Mobile Stream Test");
    let sha = hex::encode(Sha256::digest(&epub));
    let init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: sha.clone(),
                format: "epub".into(),
                size_bytes: epub.len() as u64,
                filename: "mobile.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    let key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage
        .put_bytes(&key, epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    let book_id = lib
        .upload_complete(&admin.id, &init.file_id, "mobile.epub")
        .await
        .unwrap();

    let app = library_router(Arc::new(LibraryApiState {
        library: lib,
        jwt_secret,
    }));

    // 1. Full GET
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file"))
                .header(header::AUTHORIZATION, format!("Bearer {}", login.access_token))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/epub+zip"
    );
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], &epub[..]);

    // 2. Range GET
    let range_resp = app
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(format!("/api/books/{book_id}/file"))
                .header(header::AUTHORIZATION, format!("Bearer {}", login.access_token))
                .header(header::RANGE, "bytes=0-15")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    let partial = range_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&partial[..], &epub[..16]);
}

#[tokio::test]
async fn search_matches_chinese_substrings_and_custom_title() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("boot".into()),
    );
    let admin = auth
        .bootstrap_admin("boot", "admin", "a@e.com", "Password123!")
        .await
        .unwrap();
    let inv = auth.create_invitation(&admin.id, "member", 24).await.unwrap();
    let alice = auth
        .register_with_invite(&inv, "alice", "alice@e.com", "Password123!")
        .await
        .unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    );

    // Seed a ready book owned by admin via the real upload + parse pipeline.
    let epub = make_epub_bytes("纸页与光影");
    let sha = hex::encode(Sha256::digest(&epub));
    let init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: sha.clone(),
                format: "epub".into(),
                size_bytes: epub.len() as u64,
                filename: "paper.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    let key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage
        .put_bytes(&key, epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    let book_id = lib
        .upload_complete(&admin.id, &init.file_id, "paper.epub")
        .await
        .unwrap();
    assert!(jobs.run_once().await.unwrap());
    lib.update_book(
        &admin.id,
        "admin",
        &book_id,
        Some("我的私人书名".into()),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Another user's book must stay invisible to admin's search results.
    let other_epub = make_epub_bytes("纸页秘密");
    let other_sha = hex::encode(Sha256::digest(&other_epub));
    let other_init = lib
        .upload_init(
            &alice.id,
            UploadInitInput {
                sha256: other_sha.clone(),
                format: "epub".into(),
                size_bytes: other_epub.len() as u64,
                filename: "secret.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    let other_key = format!("books/{}/{}.epub", &other_sha[..2], other_sha);
    storage
        .put_bytes(&other_key, other_epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    lib.upload_complete(&alice.id, &other_init.file_id, "secret.epub")
        .await
        .unwrap();
    assert!(jobs.run_once().await.unwrap());

    // < 3 chars: Chinese substring in shared title via LIKE fallback.
    let title_hits = lib.search_fts(&admin.id, "纸页", "books").await.unwrap();
    assert_eq!(title_hits.books.len(), 1);
    assert_eq!(title_hits.books[0].book_id, book_id);

    // < 3 chars: Chinese substring in custom_title.
    let custom_hits = lib.search_fts(&admin.id, "私人", "books").await.unwrap();
    assert_eq!(custom_hits.books.len(), 1);
    assert_eq!(custom_hits.books[0].book_id, book_id);

    // >= 3 chars: trigram FTS match on the shared title.
    let long_hits = lib.search_fts(&admin.id, "纸页与", "books").await.unwrap();
    assert_eq!(long_hits.books.len(), 1);
    assert_eq!(long_hits.books[0].book_id, book_id);

    // >= 3 chars: custom_title match still works via UNION LIKE branch.
    let custom_long = lib.search_fts(&admin.id, "私人书", "books").await.unwrap();
    assert_eq!(custom_long.books.len(), 1);
    assert_eq!(custom_long.books[0].book_id, book_id);

    // Ownership isolation: alice cannot see admin's private custom_title book.
    let alice_hits = lib.search_fts(&alice.id, "私人", "books").await.unwrap();
    assert!(alice_hits.books.is_empty());

    // LIKE wildcards are escaped and do not match everything.
    let percent_hits = lib.search_fts(&admin.id, "%", "books").await.unwrap();
    assert!(percent_hits.books.is_empty());
    let underscore_hits = lib.search_fts(&admin.id, "_", "books").await.unwrap();
    assert!(underscore_hits.books.is_empty());

    // Empty/whitespace query returns empty results.
    let empty = lib.search_fts(&admin.id, "   ", "books").await.unwrap();
    assert!(empty.books.is_empty());
    assert!(empty.notes.is_empty());
}

#[tokio::test]
async fn retry_parse_bumps_sync_version() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        "http://test.local".into(),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("boot".into()),
    );
    let admin = auth
        .bootstrap_admin("boot", "admin", "a@e.com", "Password123!")
        .await
        .unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    );
    let sync = SyncService::new(pools.clone());

    let epub = make_epub_bytes("Retry Parse Test");
    let sha = hex::encode(Sha256::digest(&epub));
    let init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: sha.clone(),
                format: "epub".into(),
                size_bytes: epub.len() as u64,
                filename: "retry.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    let key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage
        .put_bytes(&key, epub.clone(), "application/epub+zip")
        .await
        .unwrap();
    let book_id = lib
        .upload_complete(&admin.id, &init.file_id, "retry.epub")
        .await
        .unwrap();

    // Simulate a parse failure landing in book_files without touching sync_version.
    sqlx::query(
        "UPDATE book_files SET parse_status = 'failed', parse_error = 'boom' WHERE id = ?1",
    )
    .bind(&init.file_id)
    .execute(&pools.write)
    .await
    .unwrap();

    let before = sync.pull(&admin.id, 0).await.unwrap();
    let before_ver = before.sync_version;
    assert_eq!(before.user_books.len(), 1);
    assert_eq!(before.user_books[0].parse_status, "failed");

    lib.retry_parse(&admin.id, &book_id).await.unwrap();

    let delta = sync.pull(&admin.id, before_ver).await.unwrap();
    assert_eq!(delta.user_books.len(), 1);
    assert_eq!(delta.user_books[0].book_id, book_id);
    assert_eq!(delta.user_books[0].parse_status, "pending");
}

#[tokio::test]
async fn reading_stats_respects_timezone_offset() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("boot".into()),
    );
    let user = auth
        .bootstrap_admin("boot", "admin", "a@e.com", "Password123!")
        .await
        .unwrap();

    // 2027-01-01T16:30:00Z == 2027-01-02 00:30 in UTC+8.
    let started_at_ms: i64 = 1_798_821_000_000;
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'tz', 'epub', 10, 'books/tz/tz.epub', 'ready', ?2, ?2)",
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'TZ Book', 'embedded', ?3, ?3)",
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO reading_sessions
         (id, user_id, book_id, device_id, started_at, ended_at, duration_seconds, start_percent, end_percent, sync_version, created_at)
         VALUES (?1, ?2, ?3, 'dev-1', ?4, ?5, 300, 0.0, 0.1, 1, ?6)",
    )
    .bind(new_id())
    .bind(&user.id)
    .bind(&book_id)
    .bind(started_at_ms)
    .bind(started_at_ms + 300_000)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let sync = SyncService::new(pools.clone());
    let from = started_at_ms - 24 * 3600 * 1000;
    let to = started_at_ms + 24 * 3600 * 1000;

    let utc_plus_8 = sync.reading_stats(&user.id, from, to, 480).await.unwrap();
    assert_eq!(utc_plus_8.total_seconds, 300);
    assert_eq!(utc_plus_8.daily.len(), 1);
    assert_eq!(utc_plus_8.daily[0].day, "2027-01-02");
    assert_eq!(utc_plus_8.daily[0].seconds, 300);

    let utc = sync.reading_stats(&user.id, from, to, 0).await.unwrap();
    assert_eq!(utc.daily[0].day, "2027-01-01");

    // Out-of-range offsets are clamped to -840..=840 (UTC-14..=UTC+14).
    let clamped_high = sync.reading_stats(&user.id, from, to, 5000).await.unwrap();
    let max_offset = sync.reading_stats(&user.id, from, to, 840).await.unwrap();
    assert_eq!(clamped_high.daily[0].day, max_offset.daily[0].day);
    assert_eq!(clamped_high.daily[0].day, "2027-01-02");

    let clamped_low = sync.reading_stats(&user.id, from, to, -5000).await.unwrap();
    let min_offset = sync.reading_stats(&user.id, from, to, -840).await.unwrap();
    assert_eq!(clamped_low.daily[0].day, min_offset.daily[0].day);
    assert_eq!(clamped_low.daily[0].day, "2027-01-01");
}
