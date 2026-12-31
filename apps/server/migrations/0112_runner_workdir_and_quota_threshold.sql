ALTER TABLE `personal_runners` ADD `workspace_config` text;
--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `runner_id` text;
--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `dispatch_quota_floor_enabled` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `dispatch_quota_floor_percent` integer NOT NULL DEFAULT 15;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `runner_id` text;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `dispatch_quota_floor_enabled` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `dispatch_quota_floor_percent` integer NOT NULL DEFAULT 15;
