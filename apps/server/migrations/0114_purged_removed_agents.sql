ALTER TABLE `agent_identities` ADD `purged_at` integer;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `purged_at` integer;
--> statement-breakpoint
UPDATE `runner_accounts` SET `purged_at` = `deleted_at` WHERE `deleted_at` IS NOT NULL;
--> statement-breakpoint
UPDATE `agent_identities` SET `purged_at` = `revoked_at` WHERE `revoked_at` IS NOT NULL AND `scope` = 'global';
