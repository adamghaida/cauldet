CREATE INDEX IF NOT EXISTS trades_user ON trades (user_id, id);
CREATE TABLE IF NOT EXISTS portfolio_basis (
    user_id INTEGER PRIMARY KEY, last_trade INTEGER NOT NULL, realized_sales REAL NOT NULL, positions_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
    user_id INTEGER NOT NULL, day INTEGER NOT NULL, ts REAL NOT NULL,
    value REAL NOT NULL, pnl REAL NOT NULL,
    PRIMARY KEY (user_id, day));
