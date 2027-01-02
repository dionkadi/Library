use crate::db::{now_ms, DbPools};
use crate::error::AppError;
use serde::{Deserialize, Serialize};

const ALLOWED_SHELF_STATUSES: [&str; 4] = ["unread", "reading", "finished", "archived"];

fn validate_shelf_status(status: &str) -> Result<(), AppError> {
    if ALLOWED_SHELF_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!(
            "invalid shelf_status: {status}; expected one of unread, reading, finished, archived"
        )))
    }
}

fn validate_anchor_type(anchor_type: &str) -> Result<(), AppError> {
    match anchor_type {
        "epub-cfi" | "pdf-rect" => Ok(()),
        _ => Err(AppError::BadRequest(format!(
            "invalid anchor_type: {anchor_type}; expected epub-cfi or pdf-rect"
        ))),
    }
}

fn validate_progress_anchor(anchor_json: &str) -> Result<(), AppError> {
    let value: serde_json::Value = serde_json::from_str(anchor_json)
        .map_err(|_| AppError::BadRequest("invalid progress_anchor_json".into()))?;
    let anchor_type = value
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::BadRequest("progress_anchor_json missing type".into()))?;
    validate_anchor_type(anchor_type)
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProgressMutation {
    pub book_id: String,
    pub shelf_status: Option<String>,
    pub progress_anchor_json: String,
    pub progress_percent: f64,
    pub device_id: String,
    pub last_read_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AnnotationMutation {
    pub id: String,
    pub book_id: String,
    pub anchor_type: String,
    pub anchor_json: String,
    pub quote_text: String,
    pub context_prefix: String,
    pub context_suffix: String,
    pub note_markdown: String,
    pub color: String,
    pub tags_json: String,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShelfMutation {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShelfBookMutation {
    pub shelf_id: String,
    pub user_book_id: String,
    pub added_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReadingSessionMutation {
    pub id: String,
    pub book_id: String,
    pub device_id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub duration_seconds: i64,
    pub start_percent: f64,
    pub end_percent: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncPushPayload {
    #[serde(default)]
    pub progress: Vec<ProgressMutation>,
    #[serde(default)]
    pub annotations: Vec<AnnotationMutation>,
    #[serde(default)]
    pub shelves: Vec<ShelfMutation>,
    #[serde(default)]
    pub shelf_books: Vec<ShelfBookMutation>,
    #[serde(default)]
    pub reading_sessions: Vec<ReadingSessionMutation>,
}

#[derive(Debug, Serialize)]
pub struct SyncPushResult {
    pub sync_version: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncUserBookRow {
    pub id: String,
    pub book_id: String,
    pub title: String,
    pub custom_title: Option<String>,
    pub authors_json: String,
    pub format: String,
    pub parse_status: String,
    pub storage_tier: String,
    pub cover_key: Option<String>,
    pub page_count: Option<i64>,
    pub shelf_status: String,
    pub progress_anchor_json: Option<String>,
    pub progress_percent: f64,
    pub total_read_seconds: i64,
    pub last_device_id: Option<String>,
    pub last_read_at: Option<i64>,
    pub sync_version: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncAnnotationRow {
    pub id: String,
    pub book_id: String,
    pub anchor_type: String,
    pub anchor_json: String,
    pub quote_text: String,
    pub context_prefix: String,
    pub context_suffix: String,
    pub note_markdown: String,
    pub color: String,
    pub tags_json: String,
    pub sync_version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncShelfRow {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub sync_version: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncShelfBookRow {
    pub shelf_id: String,
    pub user_book_id: String,
    pub added_at: i64,
    pub sync_version: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SyncReadingSessionRow {
    pub id: String,
    pub book_id: String,
    pub device_id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub duration_seconds: i64,
    pub start_percent: f64,
    pub end_percent: f64,
    pub sync_version: i64,
}

#[derive(Debug, Serialize)]
pub struct SyncPullResponse {
    pub sync_version: i64,
    pub user_books: Vec<SyncUserBookRow>,
    pub annotations: Vec<SyncAnnotationRow>,
    pub shelves: Vec<SyncShelfRow>,
    pub shelf_books: Vec<SyncShelfBookRow>,
    pub reading_sessions: Vec<SyncReadingSessionRow>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct DailyReadingBucket {
    pub day: String,
    pub seconds: i64,
}

#[derive(Debug, Serialize)]
pub struct ReadingStatsResponse {
    pub total_seconds: i64,
    pub daily: Vec<DailyReadingBucket>,
}

pub struct SyncService {
    pools: DbPools,
}

impl SyncService {
    pub fn new(pools: DbPools) -> Self {
        Self { pools }
    }

    pub async fn push(&self, user_id: &str, payload: SyncPushPayload) -> Result<SyncPushResult, AppError> {
        // Validate all enum-like fields before opening a transaction or binding to SQLite.
        for p in &payload.progress {
            if let Some(ref status) = p.shelf_status {
                validate_shelf_status(status)?;
            }
            validate_progress_anchor(&p.progress_anchor_json)?;
        }
        for a in &payload.annotations {
            validate_anchor_type(&a.anchor_type)?;
        }

        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;

        sqlx::query("UPDATE sync_counters SET current_version = current_version + 1 WHERE user_id = ?1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?;

        // 1. Reading progress (LWW by last_read_at)
        for p in payload.progress {
            let res = sqlx::query(
                "UPDATE user_books
                 SET progress_anchor_json = ?1,
                     progress_percent = ?2,
                     shelf_status = COALESCE(?3, CASE WHEN shelf_status = 'unread' THEN 'reading' ELSE shelf_status END),
                     last_device_id = ?4,
                     last_read_at = ?5,
                     sync_version = ?6,
                     updated_at = ?7
                 WHERE user_id = ?8 AND book_id = ?9
                   AND (last_read_at IS NULL OR last_read_at <= ?5)",
            )
            .bind(&p.progress_anchor_json)
            .bind(p.progress_percent.clamp(0.0, 1.0))
            .bind(p.shelf_status.as_deref())
            .bind(&p.device_id)
            .bind(p.last_read_at)
            .bind(ver)
            .bind(now)
            .bind(user_id)
            .bind(&p.book_id)
            .execute(&mut *tx)
            .await?;

            if res.rows_affected() > 0 {
                let touched = now.max(p.last_read_at);
                sqlx::query(
                    "UPDATE book_files
                     SET last_accessed_at = MAX(last_accessed_at, ?1)
                     WHERE id = (SELECT file_id FROM books WHERE id = ?2)",
                )
                .bind(touched)
                .bind(&p.book_id)
                .execute(&mut *tx)
                .await?;
            }
        }

        // 2. Annotations (idempotent UUID v7 upsert, LWW by updated_at + soft delete)
        for a in payload.annotations {
            sqlx::query(
                "INSERT INTO annotations
                 (id, user_id, book_id, anchor_type, anchor_json, quote_text, context_prefix, context_suffix,
                  note_markdown, color, tags_json, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                    anchor_json = excluded.anchor_json,
                    note_markdown = excluded.note_markdown,
                    color = excluded.color,
                    tags_json = excluded.tags_json,
                    deleted_at = excluded.deleted_at,
                    updated_at = excluded.updated_at,
                    sync_version = excluded.sync_version
                 WHERE annotations.user_id = ?2 AND annotations.updated_at <= excluded.updated_at",
            )
            .bind(&a.id)
            .bind(user_id)
            .bind(&a.book_id)
            .bind(&a.anchor_type)
            .bind(&a.anchor_json)
            .bind(&a.quote_text)
            .bind(&a.context_prefix)
            .bind(&a.context_suffix)
            .bind(&a.note_markdown)
            .bind(&a.color)
            .bind(&a.tags_json)
            .bind(ver)
            .bind(now)
            .bind(a.updated_at)
            .bind(a.deleted_at)
            .execute(&mut *tx)
            .await?;
        }

        // 3. Shelves & Shelf-Book links
        for s in payload.shelves {
            sqlx::query(
                "INSERT INTO shelves (id, user_id, name, sort_order, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    sort_order = excluded.sort_order,
                    deleted_at = excluded.deleted_at,
                    updated_at = excluded.updated_at,
                    sync_version = excluded.sync_version
                 WHERE shelves.user_id = ?2 AND shelves.updated_at <= excluded.updated_at",
            )
            .bind(&s.id)
            .bind(user_id)
            .bind(&s.name)
            .bind(s.sort_order)
            .bind(ver)
            .bind(now)
            .bind(s.updated_at)
            .bind(s.deleted_at)
            .execute(&mut *tx)
            .await?;
        }

        for sb in payload.shelf_books {
            sqlx::query(
                "INSERT INTO shelf_books (shelf_id, user_book_id, added_at, sync_version, deleted_at)
                 SELECT ?1, ?2, ?3, ?4, ?5
                 WHERE EXISTS (SELECT 1 FROM shelves WHERE id = ?1 AND user_id = ?6)
                   AND EXISTS (SELECT 1 FROM user_books WHERE id = ?2 AND user_id = ?6)
                 ON CONFLICT(shelf_id, user_book_id) DO UPDATE SET
                    deleted_at = excluded.deleted_at,
                    sync_version = excluded.sync_version",
            )
            .bind(&sb.shelf_id)
            .bind(&sb.user_book_id)
            .bind(sb.added_at)
            .bind(ver)
            .bind(sb.deleted_at)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        }

        // 4. Reading sessions (idempotent INSERT OR IGNORE + atomic total_read_seconds increment)
        for rs in payload.reading_sessions {
            if rs.duration_seconds <= 0 || rs.duration_seconds > 86_400 {
                continue;
            }
            let res = sqlx::query(
                "INSERT OR IGNORE INTO reading_sessions
                 (id, user_id, book_id, device_id, started_at, ended_at, duration_seconds, start_percent, end_percent, sync_version, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )
            .bind(&rs.id)
            .bind(user_id)
            .bind(&rs.book_id)
            .bind(&rs.device_id)
            .bind(rs.started_at)
            .bind(rs.ended_at)
            .bind(rs.duration_seconds)
            .bind(rs.start_percent)
            .bind(rs.end_percent)
            .bind(ver)
            .bind(now)
            .execute(&mut *tx)
            .await?;

            if res.rows_affected() == 1 {
                let ub_res = sqlx::query(
                    "UPDATE user_books SET total_read_seconds = total_read_seconds + ?1, sync_version = ?2, updated_at = ?3
                     WHERE user_id = ?4 AND book_id = ?5",
                )
                .bind(rs.duration_seconds)
                .bind(ver)
                .bind(now)
                .bind(user_id)
                .bind(&rs.book_id)
                .execute(&mut *tx)
                .await?;

                if ub_res.rows_affected() > 0 {
                    sqlx::query(
                        "UPDATE book_files
                         SET last_accessed_at = MAX(last_accessed_at, ?1)
                         WHERE id = (SELECT file_id FROM books WHERE id = ?2)",
                    )
                    .bind(now)
                    .bind(&rs.book_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }

        tx.commit().await?;
        Ok(SyncPushResult { sync_version: ver })
    }

    pub async fn pull(&self, user_id: &str, since: i64) -> Result<SyncPullResponse, AppError> {
        let sync_version: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&self.pools.read)
            .await?;

        let user_books = sqlx::query_as::<_, SyncUserBookRow>(
            "SELECT ub.id, ub.book_id, b.title, ub.custom_title, b.authors_json,
                    bf.format, bf.parse_status, bf.storage_tier, bf.cover_key, bf.page_count,
                    ub.shelf_status, ub.progress_anchor_json, ub.progress_percent,
                    ub.total_read_seconds, ub.last_device_id, ub.last_read_at,
                    ub.sync_version, ub.updated_at, ub.deleted_at
             FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let annotations = sqlx::query_as::<_, SyncAnnotationRow>(
            "SELECT id, book_id, anchor_type, anchor_json, quote_text, context_prefix, context_suffix,
                    note_markdown, color, tags_json, sync_version, created_at, updated_at, deleted_at
             FROM annotations WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let shelves = sqlx::query_as::<_, SyncShelfRow>(
            "SELECT id, name, sort_order, sync_version, updated_at, deleted_at
             FROM shelves WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let shelf_books = sqlx::query_as::<_, SyncShelfBookRow>(
            "SELECT sb.shelf_id, sb.user_book_id, sb.added_at, sb.sync_version, sb.deleted_at
             FROM shelf_books sb
             JOIN shelves s ON s.id = sb.shelf_id
             WHERE s.user_id = ?1 AND sb.sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        let reading_sessions = sqlx::query_as::<_, SyncReadingSessionRow>(
            "SELECT id, book_id, device_id, started_at, ended_at, duration_seconds, start_percent, end_percent, sync_version
             FROM reading_sessions WHERE user_id = ?1 AND sync_version > ?2",
        )
        .bind(user_id)
        .bind(since)
        .fetch_all(&self.pools.read)
        .await?;

        Ok(SyncPullResponse {
            sync_version,
            user_books,
            annotations,
            shelves,
            shelf_books,
            reading_sessions,
        })
    }

    /// Aggregate reading sessions into local calendar days.
    ///
    /// `from_ms`/`to_ms` remain UTC Unix-ms bounds on `started_at` (unchanged),
    /// while `tz_offset_minutes` (clamped to the real-world range `-840..=840`,
    /// i.e. UTC-14:00..=UTC+14:00) shifts the day bucket boundary so streaks
    /// follow the reader's local midnight.
    pub async fn reading_stats(
        &self,
        user_id: &str,
        from_ms: i64,
        to_ms: i64,
        tz_offset_minutes: i32,
    ) -> Result<ReadingStatsResponse, AppError> {
        let tz_offset_seconds = i64::from(tz_offset_minutes.clamp(-840, 840)) * 60;
        let daily = sqlx::query_as::<_, DailyReadingBucket>(
            "SELECT strftime('%Y-%m-%d', (started_at / 1000) + ?4, 'unixepoch') AS day,
                    SUM(duration_seconds) AS seconds
             FROM reading_sessions
             WHERE user_id = ?1 AND started_at >= ?2 AND started_at <= ?3
             GROUP BY day
             ORDER BY day ASC",
        )
        .bind(user_id)
        .bind(from_ms)
        .bind(to_ms)
        .bind(tz_offset_seconds)
        .fetch_all(&self.pools.read)
        .await?;

        let total_seconds = daily.iter().map(|d| d.seconds).sum();
        Ok(ReadingStatsResponse { total_seconds, daily })
    }
}
