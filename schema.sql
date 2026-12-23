CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    balance REAL NOT NULL CHECK (balance >= -0.000001),
    is_admin INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL,
    notify INTEGER NOT NULL DEFAULT 1,  -- 0 = no notification emails
    anonymous_mode INTEGER NOT NULL DEFAULT 0 CHECK (anonymous_mode IN (0, 1)),
    unsub_token TEXT,                   -- the secret in this person's unsubscribe link
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'admin')),  -- is_admin = (role = 'admin')
    suspended INTEGER NOT NULL DEFAULT 0);  -- 1 = can look, but not trade, post or create
CREATE TABLE IF NOT EXISTS profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    bio TEXT NOT NULL DEFAULT '', class_year INTEGER, major TEXT NOT NULL DEFAULT '',
    avatar BLOB);
CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    followed_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    PRIMARY KEY (follower_id, followed_id),
    CHECK (follower_id <> followed_id));
CREATE INDEX IF NOT EXISTS follows_followed ON follows (followed_id, follower_id);
CREATE TABLE IF NOT EXISTS markets (
    id INTEGER PRIMARY KEY, question TEXT NOT NULL, description TEXT NOT NULL,
    creator_id INTEGER NOT NULL, b REAL NOT NULL,
    q_yes REAL NOT NULL DEFAULT 0, q_no REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', outcome TEXT,
    closes_at REAL NOT NULL, created REAL NOT NULL, resolved_at REAL,
    version INTEGER NOT NULL DEFAULT 0,
    outcomes_json TEXT, void_reason TEXT,
    group_id INTEGER,  -- NULL = a campus-wide market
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
    anonymous INTEGER NOT NULL DEFAULT 0 CHECK (anonymous IN (0, 1)),
    prices_after_json TEXT,
    peer INTEGER NOT NULL DEFAULT 0 CHECK (peer IN (0, 1)),
    flat REAL NOT NULL DEFAULT 0,
    moved REAL);  -- shares that went through the market maker (so a trade can be undone); NULL on old trades
CREATE INDEX IF NOT EXISTS trades_market ON trades (market_id, id);
CREATE TABLE IF NOT EXISTS outcome_positions (
    user_id INTEGER NOT NULL, market_id INTEGER NOT NULL, outcome_id TEXT NOT NULL,
    shares REAL NOT NULL DEFAULT 0 CHECK (shares >= -0.000001),
    PRIMARY KEY (user_id, market_id, outcome_id));
CREATE INDEX IF NOT EXISTS outcome_positions_market ON outcome_positions (market_id, outcome_id);
-- Groups: anyone can make one. Markets in a private group are visible to its members only.
CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
    owner_id INTEGER NOT NULL, is_private INTEGER NOT NULL DEFAULT 0,
    invite_code TEXT UNIQUE NOT NULL, created REAL NOT NULL,
    mode TEXT NOT NULL DEFAULT 'public' CHECK (mode IN ('public', 'private', 'invite', 'passcode')),
    invite_active INTEGER NOT NULL DEFAULT 0 CHECK (invite_active IN (0, 1)),
    passcode_hash TEXT, access_version INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS group_requests (
    group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, requested REAL NOT NULL,
    PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS group_passcode_attempts (
    group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, window INTEGER NOT NULL, attempts INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id));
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
CREATE INDEX IF NOT EXISTS trades_user ON trades (user_id, id);
CREATE TABLE IF NOT EXISTS portfolio_basis (
    user_id INTEGER PRIMARY KEY, last_trade INTEGER NOT NULL, realized_sales REAL NOT NULL, positions_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
    user_id INTEGER NOT NULL, day INTEGER NOT NULL, ts REAL NOT NULL,
    value REAL NOT NULL, pnl REAL NOT NULL,
    PRIMARY KEY (user_id, day));
CREATE TABLE IF NOT EXISTS limit_orders (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    market_id INTEGER NOT NULL,
    side TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('buy', 'sell')),
    quantity REAL NOT NULL CHECK (quantity >= 0.01),
    limit_price REAL NOT NULL CHECK (limit_price BETWEEN 0.01 AND 0.99),
    anonymous INTEGER NOT NULL CHECK (anonymous IN (0, 1)),
    filled_quantity REAL NOT NULL DEFAULT 0 CHECK (filled_quantity BETWEEN 0 AND quantity),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'filled', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS limit_orders_market ON limit_orders (market_id, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS limit_orders_user ON limit_orders (user_id) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS reputation_votes (
    market_id INTEGER NOT NULL REFERENCES markets (id) ON DELETE CASCADE,
    voter_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    truthful INTEGER NOT NULL CHECK (truthful IN (0, 1)),
    PRIMARY KEY (market_id, voter_id));
CREATE TABLE IF NOT EXISTS reputation_reports (
    market_id INTEGER PRIMARY KEY REFERENCES markets (id) ON DELETE CASCADE,
    reason TEXT NOT NULL, created REAL NOT NULL, reviewed REAL);
CREATE TABLE IF NOT EXISTS settlement_reports (
    id INTEGER PRIMARY KEY,
    market_id INTEGER NOT NULL REFERENCES markets (id),
    reporter_id INTEGER NOT NULL REFERENCES users (id),
    reason TEXT NOT NULL, created REAL NOT NULL, reviewed REAL,
    email_requested INTEGER NOT NULL DEFAULT 0 CHECK (email_requested IN (0, 1)),
    UNIQUE (market_id, reporter_id));
CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY,
    group_id INTEGER REFERENCES groups (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
    ts REAL NOT NULL);
CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages (group_id, id);
-- Every action taken from the admin dashboard: who, what, to what.
CREATE TABLE IF NOT EXISTS admin_log (
    id INTEGER PRIMARY KEY, actor_id INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', created REAL NOT NULL);
