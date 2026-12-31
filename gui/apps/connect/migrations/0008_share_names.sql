-- Cloudroom Connect: readable links for shared ports, like vertical-ai-canvas.cloudroom.run (David, 2026-12-31).
-- A name belongs to the Mac or remote host that took it first, and never moves to another one: two accounts on one
-- address could leave code in each other's browsers. port is NULL once that port shows another app.
-- Apply before deploying the Worker that reads it.
-- Apply: wrangler d1 migrations apply cloudroom-connect --remote (from gui/apps/connect).
-- Verify: wrangler d1 execute cloudroom-connect --remote --command "SELECT name FROM pragma_table_info('share_name')".
CREATE TABLE share_name (
  name TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES server(id) ON DELETE CASCADE,
  port TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX share_name_server_id_idx ON share_name (server_id, port);
