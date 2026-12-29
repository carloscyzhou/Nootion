ALTER TABLE `agent_skills` ADD `version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `ran` text;
