CREATE TABLE IF NOT EXISTS `runner_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE cascade,
	`account_id` text NOT NULL,
	`label` text NOT NULL,
	`kind` text NOT NULL,
	`machine` text DEFAULT '' NOT NULL,
	`agent_id` text,
	`enabled` integer DEFAULT true NOT NULL,
	`state` text DEFAULT 'offline' NOT NULL,
	`desired_action` text,
	`masked_handle` text,
	`fingerprint` text,
	`quota` text,
	`plan` text,
	`last_heartbeat_at` integer,
	`deleted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `runner_accounts_owner_machine_acct_unique` ON `runner_accounts` (`owner_user_id`, `machine`, `account_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runner_accounts_owner_idx` ON `runner_accounts` (`owner_user_id`, `deleted_at`);
