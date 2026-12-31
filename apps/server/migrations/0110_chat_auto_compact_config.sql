ALTER TABLE `agent_chats` ADD `auto_compact_mode` text NOT NULL DEFAULT 'auto';
--> statement-breakpoint
ALTER TABLE `agent_chats` ADD `auto_compact_threshold` integer;
--> statement-breakpoint
ALTER TABLE `agent_chats` ADD `auto_compact_unit` text NOT NULL DEFAULT 'chars';
