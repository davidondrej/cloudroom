ALTER TABLE `plugin_state_snapshots` RENAME COLUMN `rollback_bb_version` TO `rollback_room_version`;--> statement-breakpoint
UPDATE `plugin_marketplace_icons`
SET `marketplace_name` = 'room-official'
WHERE `marketplace_name` = 'bb-official';--> statement-breakpoint
UPDATE `plugins`
SET `catalog_marketplace_name` = 'room-official'
WHERE `catalog_marketplace_name` = 'bb-official';--> statement-breakpoint
UPDATE `plugin_marketplaces`
SET `name` = 'room-official',
	`etag` = NULL,
	`last_modified` = NULL
WHERE `name` = 'bb-official';
