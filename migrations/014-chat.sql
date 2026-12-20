CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY,
    group_id INTEGER REFERENCES groups (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
    ts REAL NOT NULL);
CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages (group_id, id);
