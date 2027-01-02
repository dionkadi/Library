use crate::db::{bump_book_sync_versions, new_id, now_ms, DbPools};
use crate::error::AppError;
use crate::jobs::JobRunner;
use crate::storage::{PresignedUrl, Storage, StreamedObject};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub const ALLOWED_SHELF_STATUSES: [&str; 4] = ["unread", "reading", "finished", "archived"];

fn validate_shelf_status(status: &str) -> Result<(), AppError> {
    if ALLOWED_SHELF_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!(
            "invalid shelf_status: {status}; expected one of unread, reading, finished, archived"
        )))
    }
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[derive(Debug, Deserialize)]
pub struct UploadInitInput {
    pub sha256: String,
    pub format: String,
    pub size_bytes: u64,
    pub filename: String,
    pub has_client_cover: bool,
}

#[derive(Debug, Serialize)]
pub struct UploadInitOutput {
    pub deduplicated: bool,
    pub file_id: String,
    pub book_id: Option<String>,
    pub book_upload: Option<PresignedUrl>,
    pub cover_upload: Option<PresignedUrl>,
    pub upload_mode: String,
    pub chunk_size_bytes: Option<u64>,
    pub total_chunks: Option<u32>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchBookHit {
    pub book_id: String,
    pub title: String,
    pub authors_json: String,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct SearchNoteHit {
    pub annotation_id: String,
    pub book_id: String,
    pub quote_text: String,
    pub note_markdown: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResponse {
    pub books: Vec<SearchBookHit>,
    pub notes: Vec<SearchNoteHit>,
}

pub struct LibraryService {
    pools: DbPools,
    storage: Arc<dyn Storage>,
    jobs: Arc<JobRunner>,
    max_epub_bytes: u64,
    max_pdf_bytes: u64,
}

impl LibraryService {
    pub fn new(
        pools: DbPools,
        storage: Arc<dyn Storage>,
        jobs: Arc<JobRunner>,
        max_epub_bytes: u64,
        max_pdf_bytes: u64,
    ) -> Self {
        Self {
            pools,
            storage,
            jobs,
            max_epub_bytes,
            max_pdf_bytes,
        }
    }

    async fn next_sync_version(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, user_id: &str) -> Result<i64, AppError> {
        sqlx::query("UPDATE sync_counters SET current_version = current_version + 1 WHERE user_id = ?1")
            .bind(user_id)
            .execute(&mut **tx)
            .await?;
        let ver: i64 = sqlx::query_scalar("SELECT current_version FROM sync_counters WHERE user_id = ?1")
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?;
        Ok(ver)
    }

    async fn presign_book_upload(
        &self,
        storage_key: &str,
        file_id: &str,
        content_type: &str,
        size_bytes: u64,
    ) -> Result<(PresignedUrl, String, Option<u64>, Option<u32>), AppError> {
        if let Some(cs) = self.storage.chunk_size_bytes() {
            if cs > 0 && size_bytes > cs {
                let total_chunks = u32::try_from(size_bytes.div_ceil(cs))
                    .map_err(|_| AppError::PayloadTooLarge("file requires too many chunks".into()))?;
                let signed = self
                    .storage
                    .presign_chunked_put(
                        storage_key,
                        file_id,
                        size_bytes,
                        cs,
                        total_chunks,
                        Duration::from_secs(3600),
                    )
                    .await?;
                return Ok((signed, "chunked".into(), Some(cs), Some(total_chunks)));
            }
        }
        let signed = self
            .storage
            .presign_put(storage_key, content_type, size_bytes, Duration::from_secs(900))
            .await?;
        Ok((signed, "direct".into(), None, None))
    }

    pub async fn upload_init(&self, user_id: &str, input: UploadInitInput) -> Result<UploadInitOutput, AppError> {
        if input.sha256.len() != 64 || !input.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::BadRequest("sha256 must be 64 hex chars".into()));
        }
        let max = match input.format.as_str() {
            "epub" => self.max_epub_bytes,
            "pdf" => self.max_pdf_bytes,
            _ => return Err(AppError::BadRequest("format must be epub or pdf".into())),
        };
        if input.size_bytes == 0 || input.size_bytes > max {
            return Err(AppError::PayloadTooLarge("file exceeds size limit".into()));
        }

        let sha = input.sha256.to_lowercase();
        let now = now_ms();

        // Check existing ready file for instant deduplication
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT bf.id, b.id FROM book_files bf JOIN books b ON b.file_id = bf.id
             WHERE bf.sha256 = ?1 AND bf.parse_status = 'ready'",
        )
        .bind(&sha)
        .fetch_optional(&self.pools.read)
        .await?;

        if let Some((file_id, book_id)) = existing {
            let mut tx = self.pools.write.begin().await?;
            let ver = Self::next_sync_version(&mut tx, user_id).await?;
            sqlx::query(
                "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL)
                 ON CONFLICT(user_id, book_id) DO UPDATE SET deleted_at = NULL, sync_version = ?4, updated_at = ?5",
            )
            .bind(new_id())
            .bind(user_id)
            .bind(&book_id)
            .bind(ver)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;

            return Ok(UploadInitOutput {
                deduplicated: true,
                file_id,
                book_id: Some(book_id),
                book_upload: None,
                cover_upload: None,
                upload_mode: "direct".into(),
                chunk_size_bytes: None,
                total_chunks: None,
            });
        }

        // Resume an in-flight (uploading) row for the same sha256/uploader/format.
        // A row owned by someone else or with a different format is a true conflict.
        if let Some((file_id, storage_key, format, uploaded_by, existing_cover_key)) =
            sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>)>(
                "SELECT id, storage_key, format, uploaded_by, cover_key FROM book_files
                 WHERE sha256 = ?1 AND parse_status = 'uploading'",
            )
            .bind(&sha)
            .fetch_optional(&self.pools.read)
            .await?
        {
            if format != input.format || uploaded_by.as_deref() != Some(user_id) {
                return Err(AppError::Conflict(
                    "upload with same sha256 already in progress".into(),
                ));
            }
            let requested_cover_key =
                input.has_client_cover.then(|| format!("covers/{file_id}/thumb.webp"));
            let effective_cover_key = requested_cover_key.clone().or(existing_cover_key);
            sqlx::query(
                "UPDATE book_files
                 SET size_bytes = ?1, cover_key = COALESCE(?2, cover_key), updated_at = ?3
                 WHERE id = ?4",
            )
            .bind(input.size_bytes as i64)
            .bind(&requested_cover_key)
            .bind(now)
            .bind(&file_id)
            .execute(&self.pools.write)
            .await?;

            let content_type = if format == "epub" { "application/epub+zip" } else { "application/pdf" };
            let (book_upload, upload_mode, chunk_size_bytes, total_chunks) = self
                .presign_book_upload(&storage_key, &file_id, content_type, input.size_bytes)
                .await?;
            let cover_upload = match effective_cover_key {
                Some(ref ck) => Some(
                    self.storage
                        .presign_put(ck, "image/webp", 5 * 1024 * 1024, Duration::from_secs(900))
                        .await?,
                ),
                None => None,
            };

            return Ok(UploadInitOutput {
                deduplicated: false,
                file_id,
                book_id: None,
                book_upload: Some(book_upload),
                cover_upload,
                upload_mode,
                chunk_size_bytes,
                total_chunks,
            });
        }

        let file_id = new_id();
        let storage_key = format!("books/{}/{}.{}", &sha[..2], sha, input.format);
        let cover_key = input.has_client_cover.then(|| format!("covers/{file_id}/thumb.webp"));

        sqlx::query(
            "INSERT INTO book_files (id, sha256, format, size_bytes, storage_key, cover_key, uploaded_by, parse_status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'uploading', ?8, ?8)",
        )
        .bind(&file_id)
        .bind(&sha)
        .bind(&input.format)
        .bind(input.size_bytes as i64)
        .bind(&storage_key)
        .bind(&cover_key)
        .bind(user_id)
        .bind(now)
        .execute(&self.pools.write)
        .await
        .map_err(|_| AppError::Conflict("upload with same sha256 already in progress".into()))?;

        let content_type = if input.format == "epub" { "application/epub+zip" } else { "application/pdf" };
        let (book_upload, upload_mode, chunk_size_bytes, total_chunks) = self
            .presign_book_upload(&storage_key, &file_id, content_type, input.size_bytes)
            .await?;
        let cover_upload = match cover_key {
            Some(ref ck) => Some(
                self.storage
                    .presign_put(ck, "image/webp", 5 * 1024 * 1024, Duration::from_secs(900))
                    .await?,
            ),
            None => None,
        };

        Ok(UploadInitOutput {
            deduplicated: false,
            file_id,
            book_id: None,
            book_upload: Some(book_upload),
            cover_upload,
            upload_mode,
            chunk_size_bytes,
            total_chunks,
        })
    }

    pub async fn upload_complete(&self, user_id: &str, file_id: &str, filename: &str) -> Result<String, AppError> {
        let (storage_key, expected_size, cover_key, uploaded_by, sha256): (
            String,
            i64,
            Option<String>,
            Option<String>,
            String,
        ) = sqlx::query_as(
            "SELECT storage_key, size_bytes, cover_key, uploaded_by, sha256 FROM book_files
             WHERE id = ?1 AND parse_status = 'uploading'",
        )
        .bind(file_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("uploading file not found".into()))?;
        // Legacy/seed rows have uploaded_by NULL and remain completable; a row owned
        // by another user must not be completable by the caller.
        if let Some(owner) = uploaded_by {
            if owner != user_id {
                return Err(AppError::NotFound("uploading file not found".into()));
            }
        }

        self.storage
            .finalize_upload(&storage_key, file_id, expected_size as u64, &sha256)
            .await?;
        if let Some(ref ck) = cover_key {
            if self.storage.head(ck).await?.is_none() {
                return Err(AppError::BadRequest("client cover missing in storage".into()));
            }
        }

        let fallback_title = std::path::Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let book_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        sqlx::query(
            "UPDATE book_files SET parse_status = 'pending', last_accessed_at = ?1, updated_at = ?1 WHERE id = ?2",
        )
        .bind(now)
        .bind(file_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO books (id, file_id, title, metadata_source, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'embedded', ?4, ?4)",
        )
        .bind(&book_id)
        .bind(file_id)
        .bind(&fallback_title)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "INSERT INTO user_books (id, user_id, book_id, sync_version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        )
        .bind(new_id())
        .bind(user_id)
        .bind(&book_id)
        .bind(ver)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        self.jobs.enqueue_parse(file_id, &fallback_title).await?;
        Ok(book_id)
    }

    pub async fn get_file_url(&self, user_id: &str, book_id: &str) -> Result<PresignedUrl, AppError> {
        let storage_key: String = sqlx::query_scalar(
            "SELECT bf.storage_key FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not in user library".into()))?;

        self.storage
            .presign_get(&storage_key, Duration::from_secs(900), None)
            .await
    }

    pub async fn stream_book_file(
        &self,
        user_id: &str,
        book_id: &str,
        range: Option<&str>,
    ) -> Result<(&'static str, StreamedObject), AppError> {
        let (storage_key, format): (String, String) = sqlx::query_as(
            "SELECT bf.storage_key, bf.format FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not in user library".into()))?;

        let content_type = if format == "pdf" {
            "application/pdf"
        } else {
            "application/epub+zip"
        };
        let streamed = self.storage.open_stream(&storage_key, range).await?;
        Ok((content_type, streamed))
    }

    pub async fn get_cover_bytes(&self, user_id: &str, book_id: &str) -> Result<Vec<u8>, AppError> {
        let cover_key: Option<String> = sqlx::query_scalar(
            "SELECT bf.cover_key FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND ub.deleted_at IS NULL",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::NotFound("book not found".into()))?;

        let key = cover_key.ok_or_else(|| AppError::NotFound("cover not available".into()))?;
        let tmp = std::env::temp_dir().join(format!("cover-{}.webp", new_id()));
        let _guard = TempFileGuard(tmp.clone());
        self.storage.download_to_file(&key, &tmp).await?;
        let bytes = tokio::fs::read(&tmp)
            .await
            .map_err(|e| AppError::Internal(format!("read cover: {e}")))?;
        Ok(bytes)
    }

    pub async fn retry_parse(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let (file_id, title): (String, String) = sqlx::query_as(
            "SELECT bf.id, b.title FROM user_books ub
             JOIN books b ON b.id = ub.book_id
             JOIN book_files bf ON bf.id = b.file_id
             WHERE ub.user_id = ?1 AND ub.book_id = ?2 AND bf.parse_status = 'failed'",
        )
        .bind(user_id)
        .bind(book_id)
        .fetch_optional(&self.pools.read)
        .await?
        .ok_or_else(|| AppError::BadRequest("book is not in failed parse state".into()))?;

        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        sqlx::query("UPDATE book_files SET parse_status = 'pending', parse_error = NULL, updated_at = ?1 WHERE id = ?2")
            .bind(now)
            .bind(&file_id)
            .execute(&mut *tx)
            .await?;
        bump_book_sync_versions(&mut tx, book_id, now).await?;
        tx.commit().await?;
        self.jobs.enqueue_parse(&file_id, &title).await
    }

    pub async fn update_book(
        &self,
        user_id: &str,
        role: &str,
        book_id: &str,
        custom_title: Option<String>,
        shelf_status: Option<String>,
        shared_title: Option<String>,
        shared_authors_json: Option<String>,
    ) -> Result<(), AppError> {
        if let Some(ref status) = shelf_status {
            validate_shelf_status(status)?;
        }
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;

        if custom_title.is_some() || shelf_status.is_some() {
            sqlx::query(
                "UPDATE user_books
                 SET custom_title = COALESCE(?1, custom_title),
                     shelf_status = COALESCE(?2, shelf_status),
                     sync_version = ?3,
                     updated_at = ?4
                 WHERE user_id = ?5 AND book_id = ?6 AND deleted_at IS NULL",
            )
            .bind(&custom_title)
            .bind(&shelf_status)
            .bind(ver)
            .bind(now)
            .bind(user_id)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;
        }

        if shared_title.is_some() || shared_authors_json.is_some() {
            if role != "admin" {
                return Err(AppError::Forbidden("only admin can edit shared book metadata".into()));
            }
            sqlx::query(
                "UPDATE books
                 SET title = COALESCE(?1, title),
                     authors_json = COALESCE(?2, authors_json),
                     metadata_source = 'manual',
                     updated_at = ?3
                 WHERE id = ?4",
            )
            .bind(&shared_title)
            .bind(&shared_authors_json)
            .bind(now)
            .bind(book_id)
            .execute(&mut *tx)
            .await?;

            bump_book_sync_versions(&mut tx, book_id, now).await?;
        }

        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_user_book(&self, user_id: &str, book_id: &str) -> Result<(), AppError> {
        let now = now_ms();
        let mut tx = self.pools.write.begin().await?;
        let ver = Self::next_sync_version(&mut tx, user_id).await?;
        sqlx::query(
            "UPDATE user_books SET deleted_at = ?1, sync_version = ?2, updated_at = ?1
             WHERE user_id = ?3 AND book_id = ?4 AND deleted_at IS NULL",
        )
        .bind(now)
        .bind(ver)
        .bind(user_id)
        .bind(book_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn search_fts(&self, user_id: &str, query: &str, scope: &str) -> Result<SearchResponse, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(SearchResponse { books: vec![], notes: vec![] });
        }

        let like_pattern = format!("%{}%", escape_like(trimmed));
        let use_fts = trimmed.chars().count() >= 3;
        let fts_expr = format!("\"{}\"", trimmed.replace('"', "\"\""));
        let include_books = scope == "all" || scope == "books";
        let include_notes = scope == "all" || scope == "notes";

        let books = if include_books {
            if use_fts {
                sqlx::query_as::<_, SearchBookHit>(
                    "SELECT b.id AS book_id, b.title, b.authors_json
                     FROM books_fts f
                     JOIN books b ON b.rowid = f.rowid
                     JOIN user_books ub ON ub.book_id = b.id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL AND books_fts MATCH ?2
                     UNION
                     SELECT b.id AS book_id, b.title, b.authors_json
                     FROM user_books ub
                     JOIN books b ON b.id = ub.book_id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL
                       AND COALESCE(ub.custom_title, '') LIKE ?3 ESCAPE '\\'
                     LIMIT 30",
                )
                .bind(user_id)
                .bind(&fts_expr)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            } else {
                sqlx::query_as::<_, SearchBookHit>(
                    "SELECT b.id AS book_id, b.title, b.authors_json
                     FROM user_books ub
                     JOIN books b ON b.id = ub.book_id
                     WHERE ub.user_id = ?1 AND ub.deleted_at IS NULL
                       AND (b.title LIKE ?2 ESCAPE '\\'
                         OR b.authors_json LIKE ?2 ESCAPE '\\'
                         OR COALESCE(ub.custom_title, '') LIKE ?2 ESCAPE '\\'
                         OR COALESCE(b.description, '') LIKE ?2 ESCAPE '\\')
                     LIMIT 30",
                )
                .bind(user_id)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            }
        } else {
            vec![]
        };

        let notes = if include_notes {
            if use_fts {
                sqlx::query_as::<_, SearchNoteHit>(
                    "SELECT a.id AS annotation_id, a.book_id, a.quote_text, a.note_markdown
                     FROM annotations_fts f
                     JOIN annotations a ON a.rowid = f.rowid
                     WHERE a.user_id = ?1 AND a.deleted_at IS NULL AND annotations_fts MATCH ?2
                     LIMIT 50",
                )
                .bind(user_id)
                .bind(&fts_expr)
                .fetch_all(&self.pools.read)
                .await?
            } else {
                sqlx::query_as::<_, SearchNoteHit>(
                    "SELECT a.id AS annotation_id, a.book_id, a.quote_text, a.note_markdown
                     FROM annotations a
                     WHERE a.user_id = ?1 AND a.deleted_at IS NULL
                       AND (a.quote_text LIKE ?2 ESCAPE '\\' OR a.note_markdown LIKE ?2 ESCAPE '\\')
                     LIMIT 50",
                )
                .bind(user_id)
                .bind(&like_pattern)
                .fetch_all(&self.pools.read)
                .await?
            }
        } else {
            vec![]
        };

        Ok(SearchResponse { books, notes })
    }
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}
