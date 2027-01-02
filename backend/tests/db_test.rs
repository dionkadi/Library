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

#[tokio::test]
async fn migration_0004_adds_storage_tier_columns_constraints_and_index() {
    let pools = DbPools::connect_in_memory().await.unwrap();

    // Default values on insert without specifying new columns
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES ('f-mig', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'epub', 42, 'books/cc/c.epub', 'ready', 1234, 5678)",
    )
    .execute(&pools.write)
    .await
    .unwrap();

    let row: (String, Option<i64>, Option<i64>, i64, Option<String>) = sqlx::query_as(
        "SELECT storage_tier, backed_up_at, cover_backed_up_at, last_accessed_at, restore_error
         FROM book_files WHERE id = 'f-mig'",
    )
    .fetch_one(&pools.read)
    .await
    .unwrap();
    assert_eq!(row, ("local".into(), None, None, 0, None));

    // CHECK constraint rejects invalid storage_tier
    let bad_tier = sqlx::query(
        "UPDATE book_files SET storage_tier = 'glacier' WHERE id = 'f-mig'",
    )
    .execute(&pools.write)
    .await;
    assert!(bad_tier.is_err());

    // Valid values 'restoring' and 'cold' are accepted
    for tier in ["restoring", "cold", "local"] {
        sqlx::query("UPDATE book_files SET storage_tier = ?1 WHERE id = 'f-mig'")
            .bind(tier)
            .execute(&pools.write)
            .await
            .unwrap();
    }

    // Index exists
    let idx: Option<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_book_files_tier_access'",
    )
    .fetch_optional(&pools.read)
    .await
    .unwrap();
    assert_eq!(idx.as_deref(), Some("idx_book_files_tier_access"));
}

#[tokio::test]
async fn migration_0004_backfills_last_accessed_at_from_last_read_or_updated_at() {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql(include_str!("../migrations/0001_init.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../migrations/0002_fts5_trigram.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../migrations/0003_book_files_uploader.sql"))
        .execute(&pool)
        .await
        .unwrap();

    sqlx::query(
        "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
         VALUES ('u1', 'u1', 'u1@e.com', 'hash', 'admin', 100, 100)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, parse_status, created_at, updated_at)
         VALUES ('f-read', '1111111111111111111111111111111111111111111111111111111111111111', 'epub', 10, 'books/11/1.epub', 'ready', 100, 5000),
                ('f-unread', '2222222222222222222222222222222222222222222222222222222222222222', 'epub', 10, 'books/22/2.epub', 'ready', 100, 6000)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
         VALUES ('b-read', 'f-read', 'Read', 'embedded', 100, 100),
                ('b-unread', 'f-unread', 'Unread', 'embedded', 100, 100)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_books (id, user_id, book_id, last_read_at, sync_version, created_at, updated_at)
         VALUES ('ub-read', 'u1', 'b-read', 9000, 1, 100, 100),
                ('ub-unread', 'u1', 'b-unread', NULL, 2, 100, 100)",
    )
    .execute(&pool)
    .await
    .unwrap();

    sqlx::raw_sql(include_str!("../migrations/0004_storage_tier_and_archive.sql"))
        .execute(&pool)
        .await
        .unwrap();

    let read_ts: i64 = sqlx::query_scalar("SELECT last_accessed_at FROM book_files WHERE id = 'f-read'")
        .fetch_one(&pool)
        .await
        .unwrap();
    let unread_ts: i64 = sqlx::query_scalar("SELECT last_accessed_at FROM book_files WHERE id = 'f-unread'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(read_ts, 9000);
    assert_eq!(unread_ts, 6000);
}
