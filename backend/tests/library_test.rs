use personal_library::auth::service::AuthService;
use personal_library::db::DbPools;
use personal_library::jobs::JobRunner;
use personal_library::library::service::{LibraryService, UploadInitInput};
use personal_library::storage::{local::LocalDiskStorage, Storage};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::sync::Arc;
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
async fn upload_parse_dedup_search_and_gc() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage: Arc<dyn Storage> = Arc::new(LocalDiskStorage::new(
        dir.path().to_path_buf(),
        Some("http://test.local".into()),
        "secret-key-32-bytes-long-for-tests".into(),
    ));
    let auth = AuthService::new(pools.clone(), "jwt-secret-key-with-at-least-32-chars".into(), Some("boot".into()));
    let admin = auth.bootstrap_admin("boot", "admin", "a@e.com", "Password123!").await.unwrap();
    let inv = auth.create_invitation(&admin.id, "member", 24).await.unwrap();
    let alice = auth.register_with_invite(&inv, "alice", "alice@e.com", "Password123!").await.unwrap();

    let jobs = Arc::new(JobRunner::new(pools.clone(), storage.clone()));
    let lib = LibraryService::new(pools.clone(), storage.clone(), jobs.clone(), 200 * 1024 * 1024, 500 * 1024 * 1024);

    let epub = make_epub_bytes("Deep Rust Book");
    let sha = hex::encode(Sha256::digest(&epub));

    let init = lib.upload_init(&admin.id, UploadInitInput {
        sha256: sha.clone(),
        format: "epub".into(),
        size_bytes: epub.len() as u64,
        filename: "deep.epub".into(),
        has_client_cover: false,
    }).await.unwrap();
    assert!(!init.deduplicated);

    // Simulate direct upload to storage
    let storage_key = format!("books/{}/{}.epub", &sha[..2], sha);
    storage.put_bytes(&storage_key, epub.clone(), "application/epub+zip").await.unwrap();

    lib.upload_complete(&admin.id, &init.file_id, "deep.epub").await.unwrap();
    assert!(jobs.run_once().await.unwrap());

    // Search via FTS5
    let hits = lib.search_fts(&admin.id, "Deep", "books").await.unwrap();
    assert_eq!(hits.books.len(), 1);
    assert_eq!(hits.books[0].title, "Deep Rust Book");

    // Second user uploading same file gets instant deduplication
    let dedup = lib.upload_init(&alice.id, UploadInitInput {
        sha256: sha.clone(),
        format: "epub".into(),
        size_bytes: epub.len() as u64,
        filename: "deep_copy.epub".into(),
        has_client_cover: false,
    }).await.unwrap();
    assert!(dedup.deduplicated);

    // Both users delete -> GC with 0ms retention cleans up orphaned book_files & object
    lib.delete_user_book(&admin.id, &hits.books[0].book_id).await.unwrap();
    lib.delete_user_book(&alice.id, &hits.books[0].book_id).await.unwrap();
    let cleaned = jobs.run_gc(0, 0).await.unwrap();
    assert_eq!(cleaned, 1);
    assert!(storage.head(&storage_key).await.unwrap().is_none());
}
