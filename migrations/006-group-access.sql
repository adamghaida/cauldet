ALTER TABLE groups ADD COLUMN mode TEXT NOT NULL DEFAULT 'public' CHECK (mode IN ('public', 'private', 'invite', 'passcode'));
ALTER TABLE groups ADD COLUMN invite_active INTEGER NOT NULL DEFAULT 0 CHECK (invite_active IN (0, 1));
ALTER TABLE groups ADD COLUMN passcode_hash TEXT;
ALTER TABLE groups ADD COLUMN access_version INTEGER NOT NULL DEFAULT 0;
UPDATE groups SET mode = CASE WHEN is_private = 1 THEN 'invite' ELSE 'public' END, invite_active = 1;
CREATE TABLE IF NOT EXISTS group_requests (
    group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, requested REAL NOT NULL,
    PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS group_passcode_attempts (
    group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, window INTEGER NOT NULL, attempts INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id));
