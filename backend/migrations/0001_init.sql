CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    disabled_at INTEGER
);

CREATE TABLE invitations (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    expires_at INTEGER NOT NULL,
    used_by TEXT REFERENCES users(id),
    used_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE book_files (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    format TEXT NOT NULL CHECK (format IN ('epub', 'pdf')),
    size_bytes INTEGER NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    cover_key TEXT,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('uploading', 'pending', 'ready', 'failed')),
    parse_error TEXT,
    page_count INTEGER,
    toc_json TEXT,
    text_indexed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_book_files_status ON book_files(parse_status, updated_at);

CREATE TABLE books (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL UNIQUE REFERENCES book_files(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    authors_json TEXT NOT NULL DEFAULT '[]',
    publisher TEXT,
    isbn TEXT,
    language TEXT,
    description TEXT,
    published_at TEXT,
    metadata_source TEXT NOT NULL CHECK (metadata_source IN ('embedded', 'manual', 'scraped')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE sync_counters (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    current_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE user_books (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    custom_title TEXT,
    shelf_status TEXT NOT NULL DEFAULT 'unread'
        CHECK (shelf_status IN ('unread', 'reading', 'finished', 'archived')),
    progress_anchor_json TEXT,
    progress_percent REAL NOT NULL DEFAULT 0.0,
    total_read_seconds INTEGER NOT NULL DEFAULT 0,
    last_device_id TEXT,
    last_read_at INTEGER,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE (user_id, book_id)
);
CREATE INDEX idx_user_books_sync ON user_books(user_id, sync_version);

CREATE TABLE shelves (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX idx_shelves_sync ON shelves(user_id, sync_version);

CREATE TABLE shelf_books (
    shelf_id TEXT NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
    user_book_id TEXT NOT NULL REFERENCES user_books(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL,
    sync_version INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (shelf_id, user_book_id)
);
CREATE INDEX idx_shelf_books_sync ON shelf_books(sync_version);

CREATE TABLE annotations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    anchor_type TEXT NOT NULL CHECK (anchor_type IN ('epub-cfi', 'pdf-rect')),
    anchor_json TEXT NOT NULL,
    quote_text TEXT NOT NULL,
    context_prefix TEXT NOT NULL DEFAULT '',
    context_suffix TEXT NOT NULL DEFAULT '',
    note_markdown TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'yellow',
    tags_json TEXT NOT NULL DEFAULT '[]',
    external_ref_json TEXT,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX idx_annotations_sync ON annotations(user_id, sync_version);
CREATE INDEX idx_annotations_book ON annotations(user_id, book_id, deleted_at);

CREATE TABLE reading_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0 AND duration_seconds <= 86400),
    start_percent REAL NOT NULL,
    end_percent REAL NOT NULL,
    sync_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_reading_sessions_sync ON reading_sessions(user_id, sync_version);
CREATE INDEX idx_reading_sessions_stats ON reading_sessions(user_id, started_at);

CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    run_after INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_jobs_poll ON jobs(status, run_after);

CREATE VIRTUAL TABLE books_fts USING fts5(
    title, authors_json, description,
    content='books', content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER books_ai AFTER INSERT ON books BEGIN
    INSERT INTO books_fts(rowid, title, authors_json, description)
    VALUES (new.rowid, new.title, new.authors_json, COALESCE(new.description, ''));
END;

CREATE TRIGGER books_ad AFTER DELETE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, title, authors_json, description)
    VALUES ('delete', old.rowid, old.title, old.authors_json, COALESCE(old.description, ''));
END;

CREATE TRIGGER books_au AFTER UPDATE ON books BEGIN
    INSERT INTO books_fts(books_fts, rowid, title, authors_json, description)
    VALUES ('delete', old.rowid, old.title, old.authors_json, COALESCE(old.description, ''));
    INSERT INTO books_fts(rowid, title, authors_json, description)
    VALUES (new.rowid, new.title, new.authors_json, COALESCE(new.description, ''));
END;

CREATE VIRTUAL TABLE annotations_fts USING fts5(
    quote_text, note_markdown,
    content='annotations', content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER annotations_ai AFTER INSERT ON annotations BEGIN
    INSERT INTO annotations_fts(rowid, quote_text, note_markdown)
    VALUES (new.rowid, new.quote_text, new.note_markdown);
END;

CREATE TRIGGER annotations_ad AFTER DELETE ON annotations BEGIN
    INSERT INTO annotations_fts(annotations_fts, rowid, quote_text, note_markdown)
    VALUES ('delete', old.rowid, old.quote_text, old.note_markdown);
END;

CREATE TRIGGER annotations_au AFTER UPDATE ON annotations BEGIN
    INSERT INTO annotations_fts(annotations_fts, rowid, quote_text, note_markdown)
    VALUES ('delete', old.rowid, old.quote_text, old.note_markdown);
    INSERT INTO annotations_fts(rowid, quote_text, note_markdown)
    VALUES (new.rowid, new.quote_text, new.note_markdown);
END;
