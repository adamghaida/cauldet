CREATE TABLE IF NOT EXISTS reputation_votes (
    market_id INTEGER NOT NULL REFERENCES markets (id) ON DELETE CASCADE,
    voter_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    truthful INTEGER NOT NULL CHECK (truthful IN (0, 1)),
    PRIMARY KEY (market_id, voter_id));
CREATE TABLE IF NOT EXISTS reputation_reports (
    market_id INTEGER PRIMARY KEY REFERENCES markets (id) ON DELETE CASCADE,
    reason TEXT NOT NULL, created REAL NOT NULL, reviewed REAL);
