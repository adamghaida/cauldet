CREATE TABLE IF NOT EXISTS limit_orders (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    market_id INTEGER NOT NULL,
    side TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('buy', 'sell')),
    quantity REAL NOT NULL CHECK (quantity >= 0.01),
    limit_price REAL NOT NULL CHECK (limit_price BETWEEN 0.01 AND 0.99),
    anonymous INTEGER NOT NULL CHECK (anonymous IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'filled', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS limit_orders_market ON limit_orders (market_id, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS limit_orders_user ON limit_orders (user_id) WHERE status = 'pending';
