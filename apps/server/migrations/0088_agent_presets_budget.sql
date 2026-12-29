ALTER TABLE `agent_identities` ADD `presets` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `space_agent_settings` ADD `task_token_budget` integer DEFAULT 300000;