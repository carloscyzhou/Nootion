CREATE TABLE `agent_chats` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`project_id` text,
	`owner_user_id` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`agent_id` text,
	`model` text DEFAULT '' NOT NULL,
	`effort` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`summarized_seq` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `agent_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_chats_owner_idx` ON `agent_chats` (`space_id`,`owner_user_id`,`updated_at`);--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `plan_checked_at` integer;--> statement-breakpoint
ALTER TABLE `agent_projects` ADD `skip_review` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `handoff` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `paused` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `skip_review` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `model` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `effort` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `dispatch_note` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `chat_message_id` text;