ALTER TABLE `agent_identities` ADD `parent_agent_id` text;--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `for_task_id` text;--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `quota` text;--> statement-breakpoint
ALTER TABLE `agent_messages` ADD `question` text;--> statement-breakpoint
ALTER TABLE `agent_projects` ADD `owner_user_id` text REFERENCES users(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `owner_user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `invited_agent_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `waits_for` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `resumes_at` integer;--> statement-breakpoint
ALTER TABLE `agents` ADD `accepts` text;--> statement-breakpoint
UPDATE `agent_tasks` SET `owner_user_id` = CASE WHEN `created_by_type` = 'agent' THEN COALESCE((SELECT `owner_user_id` FROM `agents` WHERE `agents`.`id` = `agent_tasks`.`created_by_id`), '') ELSE `created_by_id` END;--> statement-breakpoint
UPDATE `agent_projects` SET `owner_user_id` = (SELECT `actor_user_id` FROM `agent_events` WHERE `event_type` = 'project_created' AND `actor_user_id` IN (SELECT `id` FROM `users`) AND json_extract(`payload`, '$.projectId') = `agent_projects`.`id` LIMIT 1);--> statement-breakpoint
UPDATE `agent_messages` SET `question` = json_object('options', json_array(), 'recommended', NULL, 'defaultAction', NULL, 'deadlineAt', `created_at` + 600000, 'askedAgentId', NULL, 'tried', json_array()) WHERE `kind` = 'question' AND `answered_at` IS NULL;
