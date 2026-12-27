CREATE TABLE `agent_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`api_token_id` text,
	`new_spaces` integer DEFAULT false NOT NULL,
	`except_space_ids` text DEFAULT '[]' NOT NULL,
	`revoked_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_identities_token_hash_unique` ON `agent_identities` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agent_identities_owner_idx` ON `agent_identities` (`owner_user_id`);--> statement-breakpoint
CREATE INDEX `agent_identities_api_token_idx` ON `agent_identities` (`api_token_id`);--> statement-breakpoint
DROP INDEX `agents_token_hash_unique`;--> statement-breakpoint
ALTER TABLE `agents` ADD `identity_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `overrides` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Every agent so far becomes an identity with its token as it is: nothing has to be connected again.
INSERT INTO `agent_identities` (`id`, `owner_user_id`, `kind`, `name`, `token_hash`, `token_prefix`, `revoked_at`, `created_at`)
SELECT `id`, `owner_user_id`, `kind`, `name`, `token_hash`, `token_prefix`, `revoked_at`, `created_at` FROM `agents`;--> statement-breakpoint
UPDATE `agents` SET `identity_id` = `id`;--> statement-breakpoint
-- Limits were copied from the space when an agent was made: those that are still the space's follow it from now on.
UPDATE `agents` SET `budget` = json_set(`budget`, '$.dailyTokenLimit', NULL) WHERE json_extract(`budget`, '$.dailyTokenLimit') = coalesce((SELECT `default_daily_token_budget` FROM `space_agent_settings` s WHERE s.`space_id` = `agents`.`space_id`), 1000000);--> statement-breakpoint
UPDATE `agents` SET `budget` = json_set(`budget`, '$.dailyCostCentsLimit', NULL) WHERE json_extract(`budget`, '$.dailyCostCentsLimit') = coalesce((SELECT `default_daily_cost_cents_budget` FROM `space_agent_settings` s WHERE s.`space_id` = `agents`.`space_id`), 2000);--> statement-breakpoint
UPDATE `agents` SET `budget` = json_set(`budget`, '$.taskTokenLimit', NULL) WHERE json_extract(`budget`, '$.taskTokenLimit') = coalesce((SELECT `default_task_token_budget` FROM `space_agent_settings` s WHERE s.`space_id` = `agents`.`space_id`), 500000);--> statement-breakpoint
CREATE INDEX `agents_identity_idx` ON `agents` (`identity_id`,`space_id`);--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `token_hash`;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `token_prefix`;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `assignee_agent_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `except_workspace_ids` text;--> statement-breakpoint
ALTER TABLE `oauth_codes` ADD `except_workspace_ids` text;--> statement-breakpoint
UPDATE `agent_tasks` SET `assignee_agent_ids` = json_array(`assignee_agent_id`) WHERE `assignee_agent_id` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `allow_worker_subtasks`;
