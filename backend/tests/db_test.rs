use personal_library::db::{new_id, now_ms, DbPools};

#[tokio::test]
async fn dual_pool_runs_migrations_and_fts5_triggers() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("library.db");
    let pools = DbPools::connect(db_path.to_str().unwrap()).await.unwrap();

    // Verify WAL mode on write pool
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode;")
        .fetch_one(&pools.write)
        .await
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");

    // Verify read pool rejects writes
    let write_on_read = sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES ('u1', 0)")
        .execute(&pools.read)
        .await;
    assert!(write_on_read.is_err());

    // Verify FTS5 trigger indexes books inserted on write pool and is searchable via read pool
    let now = now_ms();
    let file_id = new_id();
    let book_id = new_id();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES (?1, 'abc', 'epub', 100, 'books/ab/abc.epub', 'ready', ?2, ?2)"
    )
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO books (id, file_id, title, authors_json, description, metadata_source, created_at, updated_at)
         VALUES (?1, ?2, 'Designing Data-Intensive Applications', '[\"Martin Kleppmann\"]', 'Distributed systems guide', 'embedded', ?3, ?3)"
    )
    .bind(&book_id)
    .bind(&file_id)
    .bind(now)
    .execute(&pools.write)
    .await
    .unwrap();

    let found_id: String = sqlx::query_scalar(
        "SELECT b.id FROM books_fts f JOIN books b ON f.rowid = b.rowid WHERE books_fts MATCH 'Distributed'"
    )
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(found_id, book_id);
}
