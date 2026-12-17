-- Local Cloudroom SQLite. Speed up duplicate checks when discovering chats.
-- Apply through desktop Drizzle migration 0145 on startup. No cloud DB changes.
-- Verify with EXPLAIN QUERY PLAN SELECT DISTINCT provider_thread_id FROM events
-- WHERE provider_thread_id IS NOT NULL. Expect events_provider_thread_id_idx.
CREATE INDEX IF NOT EXISTS `events_provider_thread_id_idx` ON `events` (`provider_thread_id`) WHERE "events"."provider_thread_id" IS NOT NULL;
