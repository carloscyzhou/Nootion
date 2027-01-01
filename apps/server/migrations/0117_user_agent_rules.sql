ALTER TABLE `users` ADD `agent_rules` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `agent_rules_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `agent_rules_updated_at` integer;--> statement-breakpoint
UPDATE `users`
SET
  `agent_rules` = COALESCE((
    SELECT s.`rules`
    FROM `workspaces` w
    JOIN `space_agent_settings` s ON s.`space_id` = w.`id`
    WHERE w.`created_by` = `users`.`id` AND s.`rules` <> ''
    ORDER BY CASE w.`kind` WHEN 'personal' THEN 0 ELSE 1 END
    LIMIT 1
  ), ''),
  `agent_rules_version` = COALESCE((
    SELECT s.`rules_version`
    FROM `workspaces` w
    JOIN `space_agent_settings` s ON s.`space_id` = w.`id`
    WHERE w.`created_by` = `users`.`id` AND s.`rules` <> ''
    ORDER BY CASE w.`kind` WHEN 'personal' THEN 0 ELSE 1 END
    LIMIT 1
  ), 1),
  `agent_rules_updated_at` = (
    SELECT s.`updated_at`
    FROM `workspaces` w
    JOIN `space_agent_settings` s ON s.`space_id` = w.`id`
    WHERE w.`created_by` = `users`.`id` AND s.`rules` <> ''
    ORDER BY CASE w.`kind` WHEN 'personal' THEN 0 ELSE 1 END
    LIMIT 1
  );--> statement-breakpoint
UPDATE `agent_rule_versions`
SET `scope_key` = 'user:' || (
  SELECT w.`created_by` FROM `workspaces` w WHERE w.`id` = `agent_rule_versions`.`space_id`
)
WHERE `scope` = 'global'
  AND `scope_key` = 'global'
  AND EXISTS (
    SELECT 1 FROM `workspaces` w
    WHERE w.`id` = `agent_rule_versions`.`space_id` AND w.`created_by` IS NOT NULL
  );
