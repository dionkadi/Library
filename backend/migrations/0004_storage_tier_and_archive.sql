ALTER TABLE book_files ADD COLUMN storage_tier TEXT NOT NULL DEFAULT 'local'
    CHECK (storage_tier IN ('local', 'restoring', 'cold'));
ALTER TABLE book_files ADD COLUMN backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN cover_backed_up_at INTEGER;
ALTER TABLE book_files ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE book_files ADD COLUMN restore_error TEXT;

UPDATE book_files
SET last_accessed_at = COALESCE(
    (
        SELECT MAX(ub.last_read_at)
        FROM books b
        JOIN user_books ub ON ub.book_id = b.id
        WHERE b.file_id = book_files.id AND ub.last_read_at IS NOT NULL
    ),
    updated_at
)
WHERE last_accessed_at = 0;

CREATE INDEX idx_book_files_tier_access
    ON book_files(storage_tier, backed_up_at, last_accessed_at);
