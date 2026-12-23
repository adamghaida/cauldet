CREATE TABLE IF NOT EXISTS settlement_reports (
    id INTEGER PRIMARY KEY,
    market_id INTEGER NOT NULL REFERENCES markets (id),
    reporter_id INTEGER NOT NULL REFERENCES users (id),
    reason TEXT NOT NULL, created REAL NOT NULL, reviewed REAL,
    email_requested INTEGER NOT NULL DEFAULT 0 CHECK (email_requested IN (0, 1)),
    UNIQUE (market_id, reporter_id));
