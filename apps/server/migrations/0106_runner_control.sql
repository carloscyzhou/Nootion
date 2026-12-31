CREATE TABLE `personal_runners` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`token_hash` text NOT NULL,
	`machine` text DEFAULT '' NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`platform` text DEFAULT '' NOT NULL,
	`arch` text DEFAULT '' NOT NULL,
	`runner_version` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'offline' NOT NULL,
	`cli_tools` text DEFAULT '[]' NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `personal_runners_token_hash_unique` ON `personal_runners` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `personal_runners_owner_idx` ON `personal_runners` (`owner_user_id`, `revoked_at`);
--> statement-breakpoint
CREATE TABLE `runner_commands` (
	`id` text PRIMARY KEY NOT NULL,
	`runner_id` text NOT NULL REFERENCES `personal_runners`(`id`) ON DELETE CASCADE,
	`owner_user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`type` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`progress` text DEFAULT '' NOT NULL,
	`logs` text DEFAULT '' NOT NULL,
	`auth_url` text,
	`result` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `runner_commands_runner_status_idx` ON `runner_commands` (`runner_id`, `status`, `created_at`);
--> statement-breakpoint
CREATE INDEX `runner_commands_owner_idx` ON `runner_commands` (`owner_user_id`, `created_at`);
