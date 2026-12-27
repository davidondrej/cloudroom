-- Cloudroom Connect: record which Mac issued each Mac-to-Mac session so reconnects replace it instead of piling up or re-alerting.
-- Apply: wrangler d1 migrations apply cloudroom-connect --remote (from gui/apps/connect).
-- Verify: wrangler d1 execute cloudroom-connect --remote --command "SELECT name FROM pragma_table_info('session') WHERE name = 'issuer_server_id'".
ALTER TABLE session ADD COLUMN issuer_server_id TEXT;
CREATE INDEX session_issuer_idx ON session (server_id, issuer_server_id);
