-- For a database created before markets had comments. Run once.
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY, market_id INTEGER NOT NULL REFERENCES markets (id), user_id INTEGER NOT NULL REFERENCES users (id),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000), created REAL NOT NULL);
CREATE INDEX IF NOT EXISTS comments_market ON comments (market_id, id);
CREATE INDEX IF NOT EXISTS comments_user ON comments (user_id, created);
