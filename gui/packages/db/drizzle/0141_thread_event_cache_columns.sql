ALTER TABLE `threads` ADD `last_activity_at` integer;--> statement-breakpoint
ALTER TABLE `threads` ADD `last_turn_model` text;--> statement-breakpoint
ALTER TABLE `threads` ADD `last_turn_reasoning_level` text;--> statement-breakpoint
ALTER TABLE `threads` ADD `last_sender_thread_id` text;