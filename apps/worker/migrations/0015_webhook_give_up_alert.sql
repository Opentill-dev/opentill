-- 0015: the give-up alert behind GET /health/webhooks (docs/operations.md).
--
-- gave_up_since: when the webhook's current run of given-up deliveries began. gave_up_last: its latest one.
-- A give-up more than 24 h after gave_up_last starts a new run, so a receiver that stays broken alerts once
-- and then goes quiet. Both are cleared when a redelivery leaves the webhook with no failed delivery.
-- Not backfilled: deliveries that failed before this migration do not alert.
ALTER TABLE webhooks ADD COLUMN gave_up_since INTEGER;
ALTER TABLE webhooks ADD COLUMN gave_up_last INTEGER;
-- The health route reads only the runs that began inside its window.
CREATE INDEX webhooks_gave_up ON webhooks(gave_up_since) WHERE gave_up_since IS NOT NULL;
