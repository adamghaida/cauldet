-- For a database created before link-preview pictures were kept. Run once.
CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY, sig TEXT NOT NULL, png BLOB NOT NULL, made REAL NOT NULL);
