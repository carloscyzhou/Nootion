ALTER TABLE `agent_identities` ADD `model` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `effort` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_identities` ADD `tuning` text;