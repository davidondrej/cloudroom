DROP TRIGGER IF EXISTS `thread_search_segments_trigram_after_text_update`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `thread_search_segments_trigram_after_delete`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `thread_search_segments_trigram_after_insert`;
--> statement-breakpoint
DROP TABLE IF EXISTS `thread_search_segments_trigram`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `thread_search_segments_after_text_update`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `thread_search_segments_after_delete`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `thread_search_segments_after_insert`;
--> statement-breakpoint
DROP TABLE IF EXISTS `thread_search_segments_fts`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `thread_search_segments_fts` USING fts5(
  `text`,
  content = 'thread_search_segments',
  content_rowid = 'rowid',
  tokenize = 'unicode61',
  prefix = '2 3'
);
--> statement-breakpoint
INSERT INTO `thread_search_segments_fts` (`thread_search_segments_fts`)
VALUES ('rebuild');
--> statement-breakpoint
CREATE TRIGGER `thread_search_segments_after_insert`
AFTER INSERT ON `thread_search_segments`
BEGIN
  INSERT INTO `thread_search_segments_fts` (`rowid`, `text`)
  VALUES (new.`rowid`, new.`text`);
END;
--> statement-breakpoint
CREATE TRIGGER `thread_search_segments_after_delete`
AFTER DELETE ON `thread_search_segments`
BEGIN
  INSERT INTO `thread_search_segments_fts` (`thread_search_segments_fts`, `rowid`, `text`)
  VALUES ('delete', old.`rowid`, old.`text`);
END;
--> statement-breakpoint
CREATE TRIGGER `thread_search_segments_after_text_update`
AFTER UPDATE OF `id`, `text` ON `thread_search_segments`
BEGIN
  INSERT INTO `thread_search_segments_fts` (`thread_search_segments_fts`, `rowid`, `text`)
  VALUES ('delete', old.`rowid`, old.`text`);

  INSERT INTO `thread_search_segments_fts` (`rowid`, `text`)
  VALUES (new.`rowid`, new.`text`);
END;
