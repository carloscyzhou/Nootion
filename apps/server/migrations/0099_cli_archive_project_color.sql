ALTER TABLE `agents` ADD `archived` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `agent_projects` ADD `color` text;
