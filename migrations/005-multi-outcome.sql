ALTER TABLE markets ADD COLUMN outcomes_json TEXT;
ALTER TABLE trades ADD COLUMN prices_after_json TEXT;
CREATE TABLE IF NOT EXISTS outcome_positions (
    user_id INTEGER NOT NULL, market_id INTEGER NOT NULL, outcome_id TEXT NOT NULL,
    shares REAL NOT NULL DEFAULT 0 CHECK (shares >= -0.000001),
    PRIMARY KEY (user_id, market_id, outcome_id));
CREATE INDEX IF NOT EXISTS outcome_positions_market ON outcome_positions (market_id, outcome_id);
