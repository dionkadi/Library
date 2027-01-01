use personal_library::auth::service::AuthService;
use personal_library::db::{new_id, now_ms, DbPools};
use personal_library::sync::service::{
    AnnotationMutation, ProgressMutation, ReadingSessionMutation, SyncPushPayload, SyncService,
};

#[tokio::test]
async fn push_pull_idempotent_annotations_lww_progress_and_reading_time() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let auth = AuthService::new(pools.clone(), "jwt-secret-key-at-least-thirty-two-bytes".into(), Some("boot".into()));
    let user = auth.bootstrap_admin("boot", "u1", "u1@e.com", "Password123!").await.unwrap();

    // Seed a book & user_book
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    let ub_id = new_id();
    sqlx::query("INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at) VALUES (?1, 'aa', 'epub', 10, 'books/aa/aa.epub', 'ready', ?2, ?2)")
        .bind(&file_id).bind(now).execute(&pools.write).await.unwrap();
    sqlx::query("INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at) VALUES (?1, ?2, 'Test Book', 'embedded', ?3, ?3)")
        .bind(&book_id).bind(&file_id).bind(now).execute(&pools.write).await.unwrap();
    sqlx::query("INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at) VALUES (?1, ?2, ?3, 1, ?4, ?4)")
        .bind(&ub_id).bind(&user.id).bind(&book_id).bind(now).execute(&pools.write).await.unwrap();

    let svc = SyncService::new(pools.clone());
    let anno_id = new_id();
    let sess_id = new_id();

    let payload = SyncPushPayload {
        progress: vec![ProgressMutation {
            book_id: book_id.clone(),
            shelf_status: Some("reading".into()),
            progress_anchor_json: r#"{"type":"epub-cfi","cfi":"epubcfi(/6/4!/4/2:0)","percentage":0.25}"#.into(),
            progress_percent: 0.25,
            device_id: "phone-1".into(),
            last_read_at: now + 1000,
        }],
        annotations: vec![AnnotationMutation {
            id: anno_id.clone(),
            book_id: book_id.clone(),
            anchor_type: "epub-cfi".into(),
            anchor_json: r#"{"type":"epub-cfi","cfi":"epubcfi(/6/4!/4/2:0,/4/2:10)","percentage":0.25}"#.into(),
            quote_text: "Hello world".into(),
            context_prefix: "".into(),
            context_suffix: "".into(),
            note_markdown: "Great quote".into(),
            color: "yellow".into(),
            tags_json: "[]".into(),
            updated_at: now + 1000,
            deleted_at: None,
        }],
        shelves: vec![],
        shelf_books: vec![],
        reading_sessions: vec![ReadingSessionMutation {
            id: sess_id.clone(),
            book_id: book_id.clone(),
            device_id: "phone-1".into(),
            started_at: now,
            ended_at: now + 120_000,
            duration_seconds: 120,
            start_percent: 0.20,
            end_percent: 0.25,
        }],
    };

    // Push twice with same UUIDs: reading_sessions must remain idempotent (total = 120, not 240)
    let r1 = svc.push(&user.id, payload.clone()).await.unwrap();
    let r2 = svc.push(&user.id, payload).await.unwrap();
    assert!(r2.sync_version >= r1.sync_version);

    let pulled = svc.pull(&user.id, 0).await.unwrap();
    assert_eq!(pulled.user_books.len(), 1);
    assert_eq!(pulled.user_books[0].total_read_seconds, 120);
    assert_eq!(pulled.annotations.len(), 1);
    assert_eq!(pulled.reading_sessions.len(), 1);

    let stats = svc.reading_stats(&user.id, now - 10_000, now + 300_000, 0).await.unwrap();
    assert_eq!(stats.total_seconds, 120);
}
