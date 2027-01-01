-- Upgrade FTS5 tables to trigram tokenizer so CJK substrings (>= 3 chars)
-- match without word boundaries, while keeping the same content tables,
-- columns, and trigger names from 0001_init.sql.

DROP TRIGGER IF EXISTS books_ai;
DROP TRIGGER IF EXISTS books_ad;
DROP TRIGGER IF EXISTS books_au;
DROP TRIGGER IF EXISTS annotations_ai;
DROP TRIGGER IF EXISTS annotations_ad;
DROP TRIGGER IF EXISTS annotations_au;

DROP TABLE IF EXISTS books_fts;
DROP TABLE IF EXISTS annotations_fts;

CREATE VIRTUAL TABLE books_fts USING fts5(
    title, authors_json, description,
    content='books', content_rowid='rowid',
    tokenize='trigram'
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
    tokenize='trigram'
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

INSERT INTO books_fts(books_fts) VALUES('rebuild');
INSERT INTO annotations_fts(annotations_fts) VALUES('rebuild');
