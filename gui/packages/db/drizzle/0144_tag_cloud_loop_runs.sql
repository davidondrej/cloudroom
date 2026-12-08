-- Cloud Loop runs synced by older apps had no Loops tag, so the Director scan counted them as the user's threads.
-- Only a Loop run's session starts `cr_auto_`: launches and phone threads also show as "Loop run", and may lose
-- their own prefix after an agent switch. A Loop run whose session changed is tagged when its row syncs again.
UPDATE `threads` SET `origin_plugin_id` = 'automations'
WHERE `execution_target` = 'cloud' AND `title_fallback` IN ('Loop run', 'Automation run') AND `origin_plugin_id` IS NULL
  AND EXISTS (
    SELECT 1 FROM `cloudroom_threads` AS `c` WHERE `c`.`thread_id` = `threads`.`id` AND `c`.`session_id` GLOB 'cr_auto_[0-9a-f]*_[0-9]*'
  );
