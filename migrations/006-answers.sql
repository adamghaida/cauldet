-- For a database created before a question could have several answers. Run once.
ALTER TABLE markets ADD COLUMN multi INTEGER NOT NULL DEFAULT 0;
ALTER TABLE markets ADD COLUMN parent_id INTEGER;
ALTER TABLE markets ADD COLUMN answer TEXT;
CREATE INDEX IF NOT EXISTS markets_parent ON markets (parent_id);
