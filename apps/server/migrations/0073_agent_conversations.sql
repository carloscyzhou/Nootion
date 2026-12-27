ALTER TABLE `agent_identities` ADD `scope` text DEFAULT 'global' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `project_id` text REFERENCES agent_projects(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `agents` ADD `duty` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `activity` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `waited_at` integer;--> statement-breakpoint
UPDATE `agent_identities` SET `kind` = 'grok-build' WHERE `kind` = 'cursor';--> statement-breakpoint
UPDATE `agents` SET `kind` = 'grok-build' WHERE `kind` = 'cursor';--> statement-breakpoint
-- Apps join conversation by conversation from now on: what stood for a whole app only lets its conversations in.
UPDATE `agent_identities` SET `scope` = 'app' WHERE `api_token_id` IS NOT NULL OR `kind` IN ('claude-desktop', 'grok-build');--> statement-breakpoint
UPDATE `agents` SET `role` = 'worker' WHERE `identity_id` IN (SELECT `id` FROM `agent_identities` WHERE `scope` = 'app');
