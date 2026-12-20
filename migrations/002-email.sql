-- For a database created before email notifications existed. Run once.
ALTER TABLE users ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN unsub_token TEXT;
UPDATE users SET unsub_token = lower(hex(randomblob(16))) WHERE unsub_token IS NULL;
