ALTER TABLE `agent_skills` ADD `bundle_files` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_skills` ADD `bundle_hash` text;--> statement-breakpoint
ALTER TABLE `agent_skills` ADD `bundle_size` integer DEFAULT 0 NOT NULL;
