CREATE TABLE `agent_project_members` (
	`project_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`removed_at` integer,
	PRIMARY KEY(`project_id`, `agent_id`),
	FOREIGN KEY (`project_id`) REFERENCES `agent_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `agent_task_tools` (
	`task_id` text NOT NULL,
	`id` text NOT NULL,
	`agent_id` text,
	`at` integer NOT NULL,
	`name` text NOT NULL,
	`what` text DEFAULT '' NOT NULL,
	`input` text,
	`output` text,
	`ok` integer,
	`ms` integer,
	PRIMARY KEY(`task_id`, `id`),
	FOREIGN KEY (`task_id`) REFERENCES `agent_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_task_tools_at_idx` ON `agent_task_tools` (`task_id`,`at`);
--> statement-breakpoint
-- Whoever worked on a project so far is on it.
INSERT OR IGNORE INTO `agent_project_members` (`project_id`, `agent_id`)
SELECT `project_id`, `id` FROM `agents` WHERE `project_id` IS NOT NULL
UNION SELECT `project_id`, `assignee_agent_id` FROM `agent_tasks` WHERE `project_id` IS NOT NULL AND `assignee_agent_id` IN (SELECT `id` FROM `agents`)
UNION SELECT `project_id`, `last_submitted_by_agent_id` FROM `agent_tasks` WHERE `project_id` IS NOT NULL AND `last_submitted_by_agent_id` IN (SELECT `id` FROM `agents`)
UNION SELECT t.`project_id`, j.`value` FROM `agent_tasks` t, json_each(t.`assignee_agent_ids`) j WHERE t.`project_id` IS NOT NULL AND j.`value` IN (SELECT `id` FROM `agents`)
UNION SELECT p.`id`, j.`value` FROM `agent_projects` p, json_each(p.`assignee_agent_ids`) j WHERE j.`value` IN (SELECT `id` FROM `agents`);
