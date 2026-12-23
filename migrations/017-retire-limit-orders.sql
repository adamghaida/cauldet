-- Release all unused reservations and keep records of historical executions.
UPDATE limit_orders SET status = 'cancelled' WHERE status = 'pending';
