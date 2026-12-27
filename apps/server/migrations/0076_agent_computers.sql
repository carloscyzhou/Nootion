CREATE TABLE `agent_computers` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`machine` text DEFAULT '' NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`skipped_kinds` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_computers_token_hash_unique` ON `agent_computers` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agent_computers_owner_idx` ON `agent_computers` (`owner_user_id`);--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `computer_id` text;