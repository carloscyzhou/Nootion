ALTER TABLE `agent_chats` ADD `backup_mode` text NOT NULL DEFAULT 'off';
--> statement-breakpoint
UPDATE `agent_chats` SET `backup_mode` = 'manual' WHERE `backup_agent_id` IS NOT NULL;
