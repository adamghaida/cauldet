-- For a database created before buys at the price limit were counted. Run once.
ALTER TABLE trades ADD COLUMN flat REAL NOT NULL DEFAULT 0;
