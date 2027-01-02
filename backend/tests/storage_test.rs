use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use http_body_util::BodyExt;
use personal_library::api::storage::local_storage_router;
use personal_library::storage::{local::LocalDiskStorage, Storage};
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
