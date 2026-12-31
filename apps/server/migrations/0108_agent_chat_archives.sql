CREATE TABLE `agent_chat_archives` (
	`user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`chat_id` text NOT NULL REFERENCES `agent_chats`(`id`) ON DELETE CASCADE,
	`archived_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `chat_id`)
);
--> statement-breakpoint
CREATE INDEX `agent_chat_archives_chat_idx` ON `agent_chat_archives` (`chat_id`);
--> statement-breakpoint
CREATE INDEX `agent_chat_archives_user_archived_idx` ON `agent_chat_archives` (`user_id`, `archived_at`);
--> statement-breakpoint
INSERT OR IGNORE INTO `agent_chat_archives` (`user_id`, `chat_id`, `archived_at`)
SELECT `owner_user_id`, `id`, `archived_at`
FROM `agent_chats`
WHERE `archived_at` IS NOT NULL;
