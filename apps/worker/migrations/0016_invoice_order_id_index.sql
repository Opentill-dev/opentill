-- 0016: find an invoice by the order id in its metadata (GET .../invoices?orderId=, Greenfield-compatible).
--
-- A shop puts its own order id in metadata.orderId and, after a crash or a timeout, asks for the invoices of that
-- order before creating another. The order id is the text of a string, or of a whole number SQLite holds exactly;
-- a decimal, a boolean or a number beyond int64 (SQLite reads it as a REAL) has none. The route uses the same
-- expression (ORDER_ID_SQL in store-routes.ts) and SQLite uses this index only for an identical expression, so both
-- stay as they are. Additive: no column changes. The code answers correctly without the index but then parses the
-- metadata of every invoice of the store on each lookup, so apply this migration before the code that uses it;
-- building it reads every invoice once. metadata is always JSON.stringify of an object (default '{}'), so
-- json_extract cannot fail on any row.
CREATE INDEX invoices_store_order_id ON invoices(
  store_id,
  CASE WHEN json_type(metadata, '$.orderId') IN ('text', 'integer') AND typeof(json_extract(metadata, '$.orderId')) IN ('text', 'integer')
    THEN CAST(json_extract(metadata, '$.orderId') AS TEXT) END
);
