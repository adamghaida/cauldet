ALTER TABLE limit_orders ADD COLUMN filled_quantity REAL NOT NULL DEFAULT 0
    CHECK (filled_quantity BETWEEN 0 AND quantity);
UPDATE limit_orders SET filled_quantity = quantity WHERE status = 'filled';
ALTER TABLE trades ADD COLUMN peer INTEGER NOT NULL DEFAULT 0 CHECK (peer IN (0, 1));
