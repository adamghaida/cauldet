-- For a database created before groups existed. Run once, then schema.sql.
ALTER TABLE markets ADD COLUMN group_id INTEGER;
