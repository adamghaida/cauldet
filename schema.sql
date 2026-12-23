CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    balance REAL NOT NULL CHECK (balance >= -0.000001),
    is_admin INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL,
    notify INTEGER NOT NULL DEFAULT 1,  -- 0 = no notification emails
    unsub_token TEXT);                  -- the secret in this person's unsubscribe link
CREATE TABLE IF NOT EXISTS markets (
    id INTEGER PRIMARY KEY, question TEXT NOT NULL, description TEXT NOT NULL,
    creator_id INTEGER NOT NULL, b REAL NOT NULL,
    q_yes REAL NOT NULL DEFAULT 0, q_no REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', outcome TEXT,
    closes_at REAL NOT NULL, created REAL NOT NULL, resolved_at REAL,
    version INTEGER NOT NULL DEFAULT 0,
    group_id INTEGER,  -- NULL = a campus-wide market
    -- A question with several answers has multi = 1 and is never traded itself. Each answer is a
    -- market of its own, pointing back with parent_id and carrying the answer's text.
    multi INTEGER NOT NULL DEFAULT 0, parent_id INTEGER, answer TEXT);
CREATE INDEX IF NOT EXISTS markets_parent ON markets (parent_id);
CREATE TABLE IF NOT EXISTS positions (
    user_id INTEGER NOT NULL, market_id INTEGER NOT NULL,
    yes REAL NOT NULL DEFAULT 0 CHECK (yes >= -0.000001),
    no REAL NOT NULL DEFAULT 0 CHECK (no >= -0.000001),
    PRIMARY KEY (user_id, market_id));
CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, market_id INTEGER NOT NULL,
    side TEXT NOT NULL, shares REAL NOT NULL, credits REAL NOT NULL,
    p_yes_after REAL NOT NULL, ts REAL NOT NULL,
    flat REAL NOT NULL DEFAULT 0);  -- credits of a buy that filled at the price limit's flat rate
CREATE INDEX IF NOT EXISTS trades_market ON trades (market_id, id);
-- Groups: anyone can make one. Markets in a private group are visible to its members only.
CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
    owner_id INTEGER NOT NULL, is_private INTEGER NOT NULL DEFAULT 0,
    invite_code TEXT UNIQUE NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, joined REAL NOT NULL,
    PRIMARY KEY (group_id, user_id));
CREATE INDEX IF NOT EXISTS group_members_user ON group_members (user_id);
-- The discussion under each market.
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY, market_id INTEGER NOT NULL REFERENCES markets (id), user_id INTEGER NOT NULL REFERENCES users (id),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000), created REAL NOT NULL);
CREATE INDEX IF NOT EXISTS comments_market ON comments (market_id, id);
CREATE INDEX IF NOT EXISTS comments_user ON comments (user_id, created);
-- Link-preview pictures, kept so each is rendered once per change. id 0 is the site's own card;
-- otherwise the market id. `sig` records what the picture shows, to tell when it is out of date.
CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY, sig TEXT NOT NULL, png BLOB NOT NULL, made REAL NOT NULL);
-- Always empty. Writes insert NULL here when a market changed underneath them,
-- which fails the NOT NULL constraint and rolls the whole batch back.
CREATE TABLE IF NOT EXISTS guard (ok INTEGER NOT NULL);
