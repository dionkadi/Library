-- Track which user initiated an in-flight upload so resumable upload_init
-- can only be resumed by the original uploader.
-- Nullable for legacy rows (ON DELETE SET NULL keeps completed book_files).
ALTER TABLE book_files ADD COLUMN uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL;
