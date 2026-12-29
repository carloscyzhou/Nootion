CREATE TABLE `memory_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`owner_user_id` text,
	`space_id` text,
	`project_id` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`written_by_user_id` text,
	`source_agent_id` text,
	`source_task_id` text,
	`confidence` text DEFAULT 'inferred' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`supersedes_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`last_verified_at` integer,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `agent_projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`written_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `memory_entries_owner_idx` ON `memory_entries` (`owner_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `memory_entries_space_idx` ON `memory_entries` (`space_id`,`project_id`,`status`);--> statement-breakpoint
CREATE INDEX `memory_entries_supersedes_idx` ON `memory_entries` (`supersedes_id`);
