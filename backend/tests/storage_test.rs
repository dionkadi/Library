use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use http_body_util::BodyExt;
use personal_library::api::storage::local_storage_router;
use personal_library::auth::service::AuthService;
use personal_library::db::DbPools;
use personal_library::jobs::JobRunner;
use personal_library::library::service::{LibraryService, UploadInitInput};
use personal_library::storage::{local::LocalDiskStorage, Storage};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;

#[tokio::test]
async fn local_storage_presign_put_head_and_range_get() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let app = local_storage_router(local.clone());

    let put_signed = local
        .presign_put("books/ab/abcdef.epub", "application/epub+zip", 10, Duration::from_secs(60))
        .await
        .unwrap();
    let put_path = put_signed.url.strip_prefix("http://test.local").unwrap();

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(put_path)
                .body(Body::from("0123456789"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let meta = local.head("books/ab/abcdef.epub").await.unwrap().unwrap();
    assert_eq!(meta.size_bytes, 10);

    let get_signed = local
        .presign_get("books/ab/abcdef.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    let get_path = get_signed.url.strip_prefix("http://test.local").unwrap();

    let range_resp = app
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri(get_path)
                .header(header::RANGE, "bytes=2-5")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes 2-5/10"
    );
    let body = range_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"2345");
}

#[tokio::test]
async fn local_storage_presign_url_handles_none_and_trailing_slash() {
    let dir = tempfile::tempdir().unwrap();

    let relative = LocalDiskStorage::new(
        dir.path().to_path_buf(),
        None,
        "super-secret-hmac-key-at-least-32-bytes".into(),
    );
    let rel_put = relative
        .presign_put("books/ab/rel.epub", "application/epub+zip", 10, Duration::from_secs(60))
        .await
        .unwrap();
    assert!(rel_put.url.starts_with("/api/storage/direct/"), "got {}", rel_put.url);
    let rel_get = relative
        .presign_get("books/ab/rel.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    assert!(rel_get.url.starts_with("/api/storage/direct/"), "got {}", rel_get.url);

    let trimmed = LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local/".into()),
        "super-secret-hmac-key-at-least-32-bytes".into(),
    );
    let abs_get = trimmed
        .presign_get("books/ab/rel.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    assert!(
        abs_get.url.starts_with("http://test.local/api/storage/direct/"),
        "got {}",
        abs_get.url
    );
}

#[tokio::test]
async fn local_storage_returns_relative_urls_when_public_base_url_unset() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        None,
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));
    let put = local
        .presign_put("books/ab/test.epub", "application/epub+zip", 10, Duration::from_secs(60))
        .await
        .unwrap();
    let get = local
        .presign_get("books/ab/test.epub", Duration::from_secs(60), None)
        .await
        .unwrap();
    assert!(put.url.starts_with("/api/storage/direct/"));
    assert!(get.url.starts_with("/api/storage/direct/"));
}

#[tokio::test]
async fn local_storage_chunked_upload_retry_finalize_and_sha256_verification() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(
        LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "super-secret-hmac-key-at-least-32-bytes".into(),
        )
        .with_chunk_size(4),
    );
    let app = local_storage_router(local.clone());

    let data = b"0123456789";
    let sha = hex::encode(Sha256::digest(data));
    let signed = local
        .presign_chunked_put("books/ab/chunked.epub", "up-1", 10, 4, 3, Duration::from_secs(3600))
        .await
        .unwrap();
    assert!(signed.url.starts_with("/api/storage/direct/"));

    // Upload chunks 0, 1, retry chunk 1 with corrupt then correct bytes, then chunk 2
    for (idx, slice) in [(0, &data[0..4]), (1, b"XXXX" as &[u8]), (1, &data[4..8]), (2, &data[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{}?chunk_index={idx}&total_chunks=3", signed.url))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    // Wrong SHA-256 must fail and clean up .part and .part.meta
    let bad = local
        .finalize_upload("books/ab/chunked.epub", "up-1", 10, &"0".repeat(64))
        .await;
    assert!(bad.is_err());
    assert!(!local.part_path("books/ab/chunked.epub", "up-1").unwrap().exists());
    assert!(!local.meta_path("books/ab/chunked.epub", "up-1").unwrap().exists());

    // Re-upload all chunks and finalize with valid SHA-256
    for (idx, slice) in [(0, &data[0..4]), (1, &data[4..8]), (2, &data[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{}?chunk_index={idx}&total_chunks=3", signed.url))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    local
        .finalize_upload("books/ab/chunked.epub", "up-1", 10, &sha)
        .await
        .unwrap();
    let meta = local.head("books/ab/chunked.epub").await.unwrap().unwrap();
    assert_eq!(meta.size_bytes, 10);
    assert!(!local.part_path("books/ab/chunked.epub", "up-1").unwrap().exists());
    assert!(!local.meta_path("books/ab/chunked.epub", "up-1").unwrap().exists());
    let saved = tokio::fs::read(local.object_path("books/ab/chunked.epub").unwrap())
        .await
        .unwrap();
    assert_eq!(&saved[..], data);
}

#[tokio::test]
async fn local_storage_chunked_upload_rejects_missing_chunk_oversized_chunk_and_bad_sha256() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(
        LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "super-secret-hmac-key-at-least-32-bytes".into(),
        )
        .with_chunk_size(4),
    );
    let app = local_storage_router(local.clone());

    let data = b"abcdefghij";
    let sha = hex::encode(Sha256::digest(data));
    let key = "books/cd/check.epub";
    let signed = local
        .presign_chunked_put(key, "up-2", 10, 4, 3, Duration::from_secs(3600))
        .await
        .unwrap();

    // Direct token must reject chunk_index query parameter
    let direct = local
        .presign_put("books/cd/direct.epub", "application/epub+zip", 4, Duration::from_secs(60))
        .await
        .unwrap();
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(format!("{}?chunk_index=0&total_chunks=1", direct.url))
                .body(Body::from("abcd"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // Chunked token must reject missing chunk_index, wrong total_chunks, and out-of-range index
    for uri in [
        signed.url.clone(),
        format!("{}?chunk_index=0&total_chunks=2", signed.url),
        format!("{}?chunk_index=3&total_chunks=3", signed.url),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(uri)
                    .body(Body::from("abcd"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    // Oversized chunk returns 413 Payload Too Large
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(format!("{}?chunk_index=0&total_chunks=3", signed.url))
                .body(Body::from("abcde"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // Short non-final chunk returns 400 Bad Request
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(format!("{}?chunk_index=0&total_chunks=3", signed.url))
                .body(Body::from("ab"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // Upload only chunks 0 and 2 (missing chunk 1)
    for (idx, slice) in [(0, &data[0..4]), (2, &data[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{}?chunk_index={idx}&total_chunks=3", signed.url))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    // Missing chunk must fail finalize
    assert!(local.finalize_upload(key, "up-2", 10, &sha).await.is_err());

    // Upload chunk 1 with corrupt bytes, then finalize fails on SHA-256 and removes temp files
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(format!("{}?chunk_index=1&total_chunks=3", signed.url))
                .body(Body::from("ZZZZ"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(local.finalize_upload(key, "up-2", 10, &sha).await.is_err());
    assert!(!local.part_path(key, "up-2").unwrap().exists());
    assert!(!local.meta_path(key, "up-2").unwrap().exists());
    assert!(local.head(key).await.unwrap().is_none());

    // Mismatched .part.meta resets state on next chunk upload
    let part = local.part_path(key, "up-2").unwrap();
    let meta = local.meta_path(key, "up-2").unwrap();
    tokio::fs::write(&part, b"stale").await.unwrap();
    tokio::fs::write(
        &meta,
        br#"{"size_bytes":999,"chunk_size":4,"total_chunks":3,"completed":[0,1,2]}"#,
    )
    .await
    .unwrap();
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(format!("{}?chunk_index=0&total_chunks=3", signed.url))
                .body(Body::from(&data[0..4]))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(local.finalize_upload(key, "up-2", 10, &sha).await.is_err());
}

#[tokio::test]
async fn local_storage_cleans_up_stale_part_files() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        None,
        "super-secret-hmac-key-at-least-32-bytes".into(),
    ));

    local
        .put_bytes("books/ef/keep.epub", b"keep".to_vec(), "application/epub+zip")
        .await
        .unwrap();
    let part = local.part_path("books/ef/stale.epub", "up-stale").unwrap();
    let meta = local.meta_path("books/ef/stale.epub", "up-stale").unwrap();
    let meta_name = meta.file_name().unwrap().to_str().unwrap();
    let meta_tmp = meta.with_file_name(format!("{meta_name}.01940000-0000-7000-8000-000000000001.tmp"));
    tokio::fs::write(&part, b"partial").await.unwrap();
    tokio::fs::write(&meta, b"{}").await.unwrap();
    tokio::fs::write(&meta_tmp, b"{}").await.unwrap();

    // Recent files must not be removed when max_age_ms is large
    let removed_none = local.cleanup_stale_chunks(60_000).await.unwrap();
    assert_eq!(removed_none, 0);
    assert!(part.exists());
    assert!(meta.exists());
    assert!(meta_tmp.exists());

    // With max_age_ms = 0, .part, .part.meta, and .part.meta.{uuid}.tmp are removed while final objects remain
    let removed = local.cleanup_stale_chunks(0).await.unwrap();
    assert_eq!(removed, 3);
    assert!(!part.exists());
    assert!(!meta.exists());
    assert!(!meta_tmp.exists());
    assert!(local.head("books/ef/keep.epub").await.unwrap().is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_storage_chunked_upload_handles_concurrent_chunks_without_dropping_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(
        LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "super-secret-hmac-key-at-least-32-bytes".into(),
        )
        .with_chunk_size(4),
    );
    let app = local_storage_router(local.clone());

    let total_chunks: u32 = 16;
    let data: Vec<u8> = (0..(total_chunks * 4)).map(|i| (i % 251) as u8).collect();
    let sha = hex::encode(Sha256::digest(&data));
    let key = "books/aa/concurrent.epub";
    let signed = local
        .presign_chunked_put(
            key,
            "up-conc",
            data.len() as u64,
            4,
            total_chunks,
            Duration::from_secs(3600),
        )
        .await
        .unwrap();

    let mut handles = Vec::new();
    for idx in 0..total_chunks {
        let app_clone = app.clone();
        let url = format!("{}?chunk_index={idx}&total_chunks={total_chunks}", signed.url);
        let start = (idx * 4) as usize;
        let bytes = data[start..start + 4].to_vec();
        handles.push(tokio::spawn(async move {
            // Stream in 1-byte frames with yields to force overlapping reads/writes.
            let frames: Vec<Result<bytes::Bytes, std::io::Error>> = bytes
                .into_iter()
                .map(|b| Ok(bytes::Bytes::from(vec![b])))
                .collect();
            let stream = futures_util::stream::unfold(frames.into_iter(), |mut iter| async move {
                tokio::task::yield_now().await;
                iter.next().map(|item| (item, iter))
            });
            let resp = app_clone
                .oneshot(
                    Request::builder()
                        .method(Method::PUT)
                        .uri(url)
                        .body(Body::from_stream(stream))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    let meta_bytes = tokio::fs::read(local.meta_path(key, "up-conc").unwrap())
        .await
        .unwrap();
    let meta: personal_library::storage::local::ChunkMeta =
        serde_json::from_slice(&meta_bytes).unwrap();
    let expected_completed: Vec<u32> = (0..total_chunks).collect();
    assert_eq!(meta.completed, expected_completed);

    local
        .finalize_upload(key, "up-conc", data.len() as u64, &sha)
        .await
        .unwrap();
    let saved = tokio::fs::read(local.object_path(key).unwrap())
        .await
        .unwrap();
    assert_eq!(saved, data);
}

#[tokio::test]
async fn library_service_chunked_upload_init_resume_complete_and_direct_fallback() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let local = Arc::new(
        LocalDiskStorage::new(
            dir.path().to_path_buf(),
            None,
            "super-secret-hmac-key-at-least-32-bytes".into(),
        )
        .with_chunk_size(4),
    );
    let storage: Arc<dyn Storage> = local.clone();
    let app = local_storage_router(local.clone());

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

    // Small file <= chunk_size uses direct mode
    let small = b"1234";
    let small_init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: hex::encode(Sha256::digest(small)),
                format: "epub".into(),
                size_bytes: small.len() as u64,
                filename: "small.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(small_init.upload_mode, "direct");
    assert_eq!(small_init.chunk_size_bytes, None);
    assert_eq!(small_init.total_chunks, None);

    // Larger file > chunk_size uses chunked mode (both initial and resumed)
    let large = b"0123456789";
    let large_sha = hex::encode(Sha256::digest(large));
    let init = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: large_sha.clone(),
                format: "epub".into(),
                size_bytes: large.len() as u64,
                filename: "large.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    assert!(!init.deduplicated);
    assert_eq!(init.upload_mode, "chunked");
    assert_eq!(init.chunk_size_bytes, Some(4));
    assert_eq!(init.total_chunks, Some(3));

    let resumed = lib
        .upload_init(
            &admin.id,
            UploadInitInput {
                sha256: large_sha.clone(),
                format: "epub".into(),
                size_bytes: large.len() as u64,
                filename: "large.epub".into(),
                has_client_cover: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(resumed.file_id, init.file_id);
    assert_eq!(resumed.upload_mode, "chunked");
    assert_eq!(resumed.chunk_size_bytes, Some(4));
    assert_eq!(resumed.total_chunks, Some(3));
    let upload_url = resumed.book_upload.unwrap().url;
    assert!(upload_url.starts_with("/api/storage/direct/"));

    for (idx, slice) in [(0, &large[0..4]), (1, &large[4..8]), (2, &large[8..10])] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("{upload_url}?chunk_index={idx}&total_chunks=3"))
                    .body(Body::from(slice.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    lib.upload_complete(&admin.id, &init.file_id, "large.epub")
        .await
        .unwrap();

    let (status, last_accessed_at): (String, i64) =
        sqlx::query_as("SELECT parse_status, last_accessed_at FROM book_files WHERE id = ?1")
            .bind(&init.file_id)
            .fetch_one(&pools.read)
            .await
            .unwrap();
    assert_eq!(status, "pending");
    assert!(last_accessed_at > 0);
}
