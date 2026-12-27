ALTER TABLE `threads` ADD `history_migrated_at` integer;--> statement-breakpoint
CREATE INDEX `threads_deleted_at_idx` ON `threads` (`deleted_at`) WHERE "threads"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `threads_local_starting_idx` ON `threads` (`execution_target`,`status`) WHERE "threads"."status" = 'starting' AND "threads"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `cloudroom_commands_sending_thread_idx` ON `cloudroom_commands` (`thread_id`) WHERE "cloudroom_commands"."state" = 'sending';