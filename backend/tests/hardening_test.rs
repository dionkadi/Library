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
        Some("http://test.local".into()),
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
        Some("http://test.local".into()),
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
        Some("http://test.local".into()),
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
        Some("http://test.local".into()),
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
        Some("http://test.local".into()),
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
        Some("http://test.local".into()),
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

#[test]
fn pdf_metadata_decodes_utf16be_bom() {
    use personal_library::parser::pdf::decode_pdf_string;
    let raw = [0xFE, 0xFF, 0x4E, 0x09, 0x4F, 0x53];
    assert_eq!(decode_pdf_string(&raw).as_deref(), Some("三体"));
    assert_eq!(decode_pdf_string("三体".as_bytes()).as_deref(), Some("三体"));
    assert_eq!(decode_pdf_string(b"ASCII title").as_deref(), Some("ASCII title"));
}

#[tokio::test]
async fn update_book_invalid_shelf_status_returns_bad_request() {
    use personal_library::error::AppError;

    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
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
    let lib = Arc::new(LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    ));

    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'shelf', 'epub', 10, 'books/sh/shelf.epub', 'ready', ?2, ?2)",
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'Shelf Book', 'embedded', ?3, ?3)",
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4, ?4)",
    )
    .bind(new_id())
    .bind(&admin.id)
    .bind(&book_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let err = lib
        .update_book(
            &admin.id,
            "admin",
            &book_id,
            None,
            Some("invalid".into()),
            None,
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    for valid in ["unread", "reading", "finished", "archived"] {
        lib.update_book(
            &admin.id,
            "admin",
            &book_id,
            None,
            Some(valid.into()),
            None,
            None,
        )
        .await
        .unwrap();
        let status: String =
            sqlx::query_scalar("SELECT shelf_status FROM user_books WHERE user_id = ?1 AND book_id = ?2")
                .bind(&admin.id)
                .bind(&book_id)
                .fetch_one(&pools.read)
                .await
                .unwrap();
        assert_eq!(status, valid);
    }

    // HTTP layer: invalid shelf_status maps to 400 BAD_REQUEST (not 500).
    use personal_library::api::library::{library_router, LibraryApiState};
    use personal_library::auth::jwt::sign_access_token;
    let jwt_secret = "jwt-secret-key-with-at-least-32-chars";
    let token = sign_access_token(&admin.id, "admin", jwt_secret).unwrap();
    let app = library_router(Arc::new(LibraryApiState {
        library: lib.clone(),
        jwt_secret: jwt_secret.to_string(),
    }));
    let bad = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PATCH)
                .uri(format!("/api/books/{book_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"shelf_status":"invalid"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    let bad_body: serde_json::Value =
        serde_json::from_slice(&bad.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(bad_body["code"], "BAD_REQUEST");

    let ok = app
        .oneshot(
            Request::builder()
                .method(Method::PATCH)
                .uri(format!("/api/books/{book_id}"))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"shelf_status":"finished"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn upload_init_resumes_uploading_row_with_200_and_fresh_presign() {
    use personal_library::api::library::{library_router, LibraryApiState};
    use personal_library::auth::jwt::sign_access_token;
    use personal_library::error::AppError;
    use serde_json::json;

    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let jwt_secret = "jwt-secret-key-with-at-least-32-chars".to_string();
    let auth = AuthService::new(pools.clone(), jwt_secret.clone(), Some("boot".into()));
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
    let lib = Arc::new(LibraryService::new(
        pools.clone(),
        storage.clone(),
        jobs.clone(),
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    ));
    let app = library_router(Arc::new(LibraryApiState {
        library: lib.clone(),
        jwt_secret: jwt_secret.clone(),
    }));
    let admin_token = sign_access_token(&admin.id, "admin", &jwt_secret).unwrap();
    let alice_token = sign_access_token(&alice.id, "member", &jwt_secret).unwrap();
    let sha = hex::encode(Sha256::digest(b"resumable upload payload"));

    let (status1, json1) = post_json_request(
        &app,
        "/api/books/upload-init",
        &admin_token,
        json!({
            "sha256": sha.clone(),
            "format": "epub",
            "size_bytes": 1024,
            "filename": "first.epub",
            "has_client_cover": true
        }),
    )
    .await;
    assert_eq!(status1, StatusCode::OK);
    let file_id = json1["file_id"].as_str().unwrap().to_string();
    assert_eq!(json1["deduplicated"], false);
    assert!(json1["book_upload"]["url"].is_string());
    assert!(json1["cover_upload"]["url"].is_string());
    let first_url = json1["book_upload"]["url"].as_str().unwrap().to_string();

    // Same user, same format, retry WITHOUT a cover: 200 with fresh presign,
    // existing cover_key preserved and cover_upload still returns a presigned PUT.
    let (status2, json2) = post_json_request(
        &app,
        "/api/books/upload-init",
        &admin_token,
        json!({
            "sha256": sha.clone(),
            "format": "epub",
            "size_bytes": 2048,
            "filename": "second.epub",
            "has_client_cover": false
        }),
    )
    .await;
    assert_eq!(status2, StatusCode::OK);
    assert_eq!(json2["file_id"].as_str().unwrap(), file_id);
    assert_eq!(json2["deduplicated"], false);
    assert!(json2["book_upload"]["url"].is_string());
    assert!(json2["cover_upload"]["url"].is_string());
    assert_ne!(json2["book_upload"]["url"].as_str().unwrap(), first_url);

    let (size, cover_key, parse_status, uploaded_by): (i64, Option<String>, String, Option<String>) =
        sqlx::query_as(
            "SELECT size_bytes, cover_key, parse_status, uploaded_by FROM book_files WHERE sha256 = ?1",
        )
        .bind(&sha)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(size, 2048);
    assert_eq!(cover_key.as_deref(), Some(format!("covers/{file_id}/thumb.webp").as_str()));
    assert_eq!(parse_status, "uploading");
    assert_eq!(uploaded_by.as_deref(), Some(admin.id.as_str()));
    let row_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM book_files WHERE sha256 = ?1")
        .bind(&sha)
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(row_count, 1);

    // Different user knowing the sha must get 409 Conflict, not a presigned PUT.
    let (status3, json3) = post_json_request(
        &app,
        "/api/books/upload-init",
        &alice_token,
        json!({
            "sha256": sha.clone(),
            "format": "epub",
            "size_bytes": 1024,
            "filename": "steal.epub",
            "has_client_cover": false
        }),
    )
    .await;
    assert_eq!(status3, StatusCode::CONFLICT);
    assert_eq!(json3["code"], "CONFLICT");

    // Same user with mismatched format must also get 409 Conflict.
    let (status4, json4) = post_json_request(
        &app,
        "/api/books/upload-init",
        &admin_token,
        json!({
            "sha256": sha.clone(),
            "format": "pdf",
            "size_bytes": 1024,
            "filename": "wrong.pdf",
            "has_client_cover": false
        }),
    )
    .await;
    assert_eq!(status4, StatusCode::CONFLICT);
    assert_eq!(json4["code"], "CONFLICT");

    // Rejected attempts leave the in-flight row untouched.
    let (size, cover_key, uploaded_by): (i64, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT size_bytes, cover_key, uploaded_by FROM book_files WHERE sha256 = ?1",
    )
    .bind(&sha)
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(size, 2048);
    assert!(cover_key.is_some());
    assert_eq!(uploaded_by.as_deref(), Some(admin.id.as_str()));

    // Another user cannot complete someone else's uploading row.
    let err = lib
        .upload_complete(&alice.id, &file_id, "stolen.epub")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::NotFound(_)), "expected NotFound, got {err:?}");
}

async fn post_json_request(
    app: &axum::Router,
    uri: &str,
    token: &str,
    body: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(uri)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, value)
}

#[tokio::test]
async fn sync_push_validates_shelf_and_anchor_and_preserves_finished() {
    use personal_library::error::AppError;
    use personal_library::sync::service::{
        AnnotationMutation, ProgressMutation, SyncPushPayload, SyncService,
    };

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
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'sync', 'epub', 10, 'books/sy/sync.epub', 'ready', ?2, ?2)",
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'Sync Book', 'embedded', ?3, ?3)",
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_books (id, user_id, book_id, shelf_status, sync_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'finished', 1, ?4, ?4)",
    )
    .bind(new_id())
    .bind(&user.id)
    .bind(&book_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let sync = SyncService::new(pools.clone());
    let valid_anchor = r#"{"type":"epub-cfi","cfi":"epubcfi(/6/2!/4/2:0)","percentage":0.4}"#;
    let progress = |status: Option<&str>, anchor: &str| ProgressMutation {
        book_id: book_id.clone(),
        shelf_status: status.map(|s| s.to_string()),
        progress_anchor_json: anchor.to_string(),
        progress_percent: 0.4,
        device_id: "dev-1".into(),
        last_read_at: now + 100,
    };
    let base_payload = |progress_vec, annotations| SyncPushPayload {
        progress: progress_vec,
        annotations,
        shelves: vec![],
        shelf_books: vec![],
        reading_sessions: vec![],
    };

    let err = sync
        .push(&user.id, base_payload(vec![progress(Some("bogus"), valid_anchor)], vec![]))
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let err = sync
        .push(
            &user.id,
            base_payload(vec![progress(None, r#"{"type":"bogus"}"#)], vec![]),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let err = sync
        .push(
            &user.id,
            base_payload(
                vec![],
                vec![AnnotationMutation {
                    id: new_id(),
                    book_id: book_id.clone(),
                    anchor_type: "bogus".into(),
                    anchor_json: "{}".into(),
                    quote_text: "q".into(),
                    context_prefix: "".into(),
                    context_suffix: "".into(),
                    note_markdown: "".into(),
                    color: "yellow".into(),
                    tags_json: "[]".into(),
                    updated_at: now + 100,
                    deleted_at: None,
                }],
            ),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    // No invalid payload reached SQLite.
    let status: String =
        sqlx::query_scalar("SELECT shelf_status FROM user_books WHERE user_id = ?1 AND book_id = ?2")
            .bind(&user.id)
            .bind(&book_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(status, "finished");
    let anno_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM annotations")
        .fetch_one(&pools.read)
        .await
        .unwrap();
    assert_eq!(anno_count, 0);

    // Progress push without shelf_status preserves existing 'finished'.
    sync.push(&user.id, base_payload(vec![progress(None, valid_anchor)], vec![]))
        .await
        .unwrap();
    let (status, percent, anchor): (String, f64, Option<String>) = sqlx::query_as(
        "SELECT shelf_status, progress_percent, progress_anchor_json FROM user_books WHERE user_id = ?1 AND book_id = ?2",
    )
    .bind(&user.id)
    .bind(&book_id)
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(status, "finished");
    assert!((percent - 0.4).abs() < 1e-9);
    assert_eq!(anchor.as_deref(), Some(valid_anchor));

    // Explicit status still updates.
    sync.push(&user.id, base_payload(vec![progress(Some("reading"), valid_anchor)], vec![]))
        .await
        .unwrap();
    let status: String =
        sqlx::query_scalar("SELECT shelf_status FROM user_books WHERE user_id = ?1 AND book_id = ?2")
            .bind(&user.id)
            .bind(&book_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(status, "reading");

    // Progress push without shelf_status automatically promotes 'unread' -> 'reading',
    // while keeping 'archived' untouched.
    sqlx::query(
        "UPDATE user_books SET shelf_status = 'unread', last_read_at = NULL WHERE user_id = ?1 AND book_id = ?2",
    )
    .bind(&user.id)
    .bind(&book_id)
    .execute(&pools.write)
    .await
    .unwrap();
    sync.push(&user.id, base_payload(vec![progress(None, valid_anchor)], vec![]))
        .await
        .unwrap();
    let status: String =
        sqlx::query_scalar("SELECT shelf_status FROM user_books WHERE user_id = ?1 AND book_id = ?2")
            .bind(&user.id)
            .bind(&book_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(status, "reading");

    sqlx::query(
        "UPDATE user_books SET shelf_status = 'archived', last_read_at = NULL WHERE user_id = ?1 AND book_id = ?2",
    )
    .bind(&user.id)
    .bind(&book_id)
    .execute(&pools.write)
    .await
    .unwrap();
    sync.push(&user.id, base_payload(vec![progress(None, valid_anchor)], vec![]))
        .await
        .unwrap();
    let status: String =
        sqlx::query_scalar("SELECT shelf_status FROM user_books WHERE user_id = ?1 AND book_id = ?2")
            .bind(&user.id)
            .bind(&book_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(status, "archived");
}

#[tokio::test]
async fn auth_bootstrap_token_paths_and_field_validation() {
    use personal_library::error::AppError;

    let pools = DbPools::connect_in_memory().await.unwrap();
    let auth = AuthService::new(
        pools.clone(),
        "jwt-secret-key-with-at-least-32-chars".into(),
        Some("correct-bootstrap-token".into()),
    );

    let wrong = auth
        .bootstrap_admin("wrong-token", "admin", "a@e.com", "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(wrong, AppError::Unauthorized(_)));

    let long_username = "u".repeat(65);
    let err = auth
        .bootstrap_admin("correct-bootstrap-token", &long_username, "a@e.com", "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let long_email = format!("{}@e.com", "a".repeat(250));
    let err = auth
        .bootstrap_admin("correct-bootstrap-token", "admin", &long_email, "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let err = auth
        .bootstrap_admin("correct-bootstrap-token", "admin", "not-an-email", "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let admin = auth
        .bootstrap_admin("correct-bootstrap-token", "  admin  ", "  a@e.com  ", "Password123!")
        .await
        .unwrap();
    assert_eq!(admin.username, "admin");
    assert_eq!(admin.email, "a@e.com");

    let inv = auth.create_invitation(&admin.id, "member", 24).await.unwrap();
    let err = auth
        .register_with_invite(&inv, &long_username, "b@e.com", "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");
    let err = auth
        .register_with_invite(&inv, "member1", &long_email, "Password123!")
        .await
        .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "expected BadRequest, got {err:?}");

    let member = auth
        .register_with_invite(&inv, " member1 ", " m@e.com ", "Password123!")
        .await
        .unwrap();
    assert_eq!(member.username, "member1");
    assert_eq!(member.email, "m@e.com");

    let long_device = "d".repeat(300);
    let login = auth
        .login("  member1  ", "Password123!", "dev-1", &long_device)
        .await
        .unwrap();
    assert_eq!(login.user.username, "member1");
    let sessions = auth.list_sessions(&member.id).await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].device_name.chars().count(), 128);
    assert_eq!(sessions[0].device_name, "d".repeat(128));

    // Login by padded email identifier also normalizes consistently.
    let email_login = auth
        .login("  m@e.com  ", "Password123!", "dev-2", "Web")
        .await
        .unwrap();
    assert_eq!(email_login.user.username, "member1");
}

struct FailingDownloadStorage;

#[async_trait::async_trait]
impl Storage for FailingDownloadStorage {
    async fn presign_put(
        &self,
        _key: &str,
        _content_type: &str,
        _size_bytes: u64,
        _ttl: Duration,
    ) -> Result<personal_library::storage::PresignedUrl, personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
    async fn presign_get(
        &self,
        _key: &str,
        _ttl: Duration,
        _download_filename: Option<&str>,
    ) -> Result<personal_library::storage::PresignedUrl, personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
    async fn head(
        &self,
        _key: &str,
    ) -> Result<Option<personal_library::storage::ObjectMeta>, personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
    async fn put_bytes(
        &self,
        _key: &str,
        _data: Vec<u8>,
        _content_type: &str,
    ) -> Result<(), personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
    async fn download_to_file(
        &self,
        _key: &str,
        dest: &std::path::Path,
    ) -> Result<(), personal_library::error::AppError> {
        tokio::fs::write(dest, b"partial cover")
            .await
            .map_err(|e| personal_library::error::AppError::Internal(e.to_string()))?;
        Err(personal_library::error::AppError::Internal(
            "simulated cover download failure".into(),
        ))
    }
    async fn open_stream(
        &self,
        _key: &str,
        _range: Option<&str>,
    ) -> Result<personal_library::storage::StreamedObject, personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
    async fn delete(&self, _key: &str) -> Result<(), personal_library::error::AppError> {
        Err(personal_library::error::AppError::Internal("unused".into()))
    }
}

fn snapshot_cover_temps() -> std::collections::HashSet<String> {
    std::fs::read_dir(std::env::temp_dir())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.starts_with("cover-") && n.ends_with(".webp"))
        .collect()
}

#[tokio::test]
async fn cover_download_temp_file_removed_on_error() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let storage: Arc<dyn Storage> = Arc::new(FailingDownloadStorage);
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
        jobs,
        200 * 1024 * 1024,
        500 * 1024 * 1024,
    );

    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, cover_key, parse_status, created_at, updated_at)
         VALUES (?1, 'cover', 'epub', 10, 'books/co/cover.epub', 'covers/co/thumb.webp', 'ready', ?2, ?2)",
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'Cover Book', 'embedded', ?3, ?3)",
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4, ?4)",
    )
    .bind(new_id())
    .bind(&admin.id)
    .bind(&book_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let before = snapshot_cover_temps();
    let err = lib.get_cover_bytes(&admin.id, &book_id).await.unwrap_err();
    assert!(matches!(err, personal_library::error::AppError::Internal(_)));
    let after = snapshot_cover_temps();
    let leaked: Vec<&String> = after.difference(&before).collect();
    assert!(leaked.is_empty(), "leaked temp cover files: {leaked:?}");
}

fn find_files_with_suffix(dir: &std::path::Path, suffix: &str) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(find_files_with_suffix(&path, suffix));
        } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.ends_with(suffix) {
                out.push(path);
            }
        }
    }
    out
}

#[tokio::test]
async fn local_storage_put_failure_cleans_up_uploading_temp_file() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let app = local_storage_router(local.clone());
    let signed = local
        .presign_put(
            "books/cd/too-big.epub",
            "application/epub+zip",
            5,
            Duration::from_secs(60),
        )
        .await
        .unwrap();
    let path = signed.url.strip_prefix("http://test.local").unwrap();

    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(path)
                .body(Body::from("0123456789"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(local.head("books/cd/too-big.epub").await.unwrap().is_none());
    let leftovers = find_files_with_suffix(dir.path(), ".uploading");
    assert!(leftovers.is_empty(), "leftover uploading temp files: {leftovers:?}");
}

#[test]
fn r2_maps_range_not_satisfiable_to_bad_request() {
    use personal_library::error::AppError;
    use personal_library::storage::r2::map_r2_http_status;

    assert!(matches!(
        map_r2_http_status(416, "R2 stream"),
        AppError::BadRequest(_)
    ));
    assert!(matches!(
        map_r2_http_status(404, "R2 stream"),
        AppError::NotFound(_)
    ));
    assert!(matches!(
        map_r2_http_status(500, "R2 stream"),
        AppError::Internal(_)
    ));
}

#[tokio::test]
async fn stale_uploading_gc_uses_updated_at() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let jobs = JobRunner::new(pools.clone(), storage);
    let now = now_ms();
    let file_id = new_id();
    // Created long ago but just resumed (updated_at is fresh).
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'gc1', 'epub', 10, 'books/gc/gc1.epub', 'uploading', ?2, ?3)",
    )
    .bind(&file_id)
    .bind(now - 10_000_000)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let cleaned = jobs.run_gc(1_000, 30 * 24 * 3600 * 1000).await.unwrap();
    assert_eq!(cleaned, 0);

    // Once updated_at is also stale, GC removes it.
    sqlx::query("UPDATE book_files SET updated_at = ?1 WHERE id = ?2")
        .bind(now - 5_000)
        .bind(&file_id)
        .execute(&pools.write)
        .await
        .unwrap();
    let cleaned = jobs.run_gc(1_000, 30 * 24 * 3600 * 1000).await.unwrap();
    assert_eq!(cleaned, 1);
}
