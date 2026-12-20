ALTER TABLE users ADD COLUMN anonymous_mode INTEGER NOT NULL DEFAULT 0 CHECK (anonymous_mode IN (0, 1));
ALTER TABLE trades ADD COLUMN anonymous INTEGER NOT NULL DEFAULT 0 CHECK (anonymous IN (0, 1));
