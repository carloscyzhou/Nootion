CREATE TABLE `agent_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`name` text NOT NULL,
	`page_ids` text DEFAULT '[]' NOT NULL,
	`rules` text DEFAULT '' NOT NULL,
	`repository` text DEFAULT '' NOT NULL,
	`assignee_agent_ids` text DEFAULT '[]' NOT NULL,
	`reviewer_agent_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reviewer_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_projects_space_idx` ON `agent_projects` (`space_id`);--> statement-breakpoint
ALTER TABLE `agent_messages` ADD `project_id` text REFERENCES agent_projects(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `project_id` text REFERENCES agent_projects(id) ON DELETE set null;