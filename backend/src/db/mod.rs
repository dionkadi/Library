use crate::error::AppError;
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};
use std::path::Path;
use std::str::FromStr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Clone)]
pub struct DbPools {
    pub read: SqlitePool,
    pub write: SqlitePool,
}

impl DbPools {
    pub async fn connect(db_path: &str) -> Result<Self, AppError> {
        if let Some(parent) = Path::new(db_path).parent() {
            if !parent.as_os_str().is_empty() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| AppError::Internal(format!("create db dir failed: {e}")))?;
            }
        }

        let url = format!("sqlite:{db_path}");
        let write_opts = SqliteConnectOptions::from_str(&url)?
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000))
            .pragma("cache_size", "-16000")
            .pragma("mmap_size", "134217728");

        let write = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(write_opts)
            .await?;

        sqlx::migrate!("./migrations")
            .run(&write)
            .await
            .map_err(|e| AppError::Internal(format!("migration failed: {e}")))?;

        let read_opts = SqliteConnectOptions::from_str(&url)?
            .read_only(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000))
            .pragma("cache_size", "-16000")
            .pragma("mmap_size", "134217728");

        let read = SqlitePoolOptions::new()
            .max_connections(6)
            .connect_with(read_opts)
            .await?;

        Ok(Self { read, write })
    }

    pub async fn connect_in_memory() -> Result<Self, AppError> {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")?
            .foreign_keys(true)
            .busy_timeout(Duration::from_millis(5000));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await?;
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .map_err(|e| AppError::Internal(format!("migration failed: {e}")))?;
        Ok(Self {
            read: pool.clone(),
            write: pool,
        })
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_millis() as i64
}

pub fn new_id() -> String {
    Uuid::now_v7().to_string()
}

/// Bump `sync_counters.current_version` for every user owning this book and mark
/// their `user_books` row with the new version so the next delta pull returns it.
pub async fn bump_book_sync_versions(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    book_id: &str,
    now: i64,
) -> Result<(), AppError> {
    let user_ids: Vec<String> = sqlx::query_scalar(
        "SELECT user_id FROM user_books WHERE book_id = ?1 AND deleted_at IS NULL",
    )
    .bind(book_id)
    .fetch_all(&mut **tx)
    .await?;

    for user_id in user_ids {
        sqlx::query(
            "INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 1)
             ON CONFLICT(user_id) DO UPDATE SET current_version = current_version + 1",
        )
        .bind(&user_id)
        .execute(&mut **tx)
        .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(&user_id)
            .fetch_one(&mut **tx)
            .await?;
        sqlx::query(
            "UPDATE user_books SET sync_version = ?1, updated_at = ?2
             WHERE user_id = ?3 AND book_id = ?4",
        )
        .bind(ver)
        .bind(now)
        .bind(&user_id)
        .bind(book_id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}
