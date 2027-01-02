CREATE TABLE `agent_chat_cli_sessions` (
	`chat_id` text NOT NULL REFERENCES `agent_chats`(`id`) ON DELETE CASCADE,
	`agent_id` text NOT NULL,
	`kind` text NOT NULL,
	`account_id` text,
	`runner_id` text,
	`cli_session_id` text NOT NULL,
	`fingerprint` text,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`chat_id`, `agent_id`)
);
--> statement-breakpoint
CREATE INDEX `agent_chat_cli_sessions_chat_idx` ON `agent_chat_cli_sessions` (`chat_id`);
--> statement-breakpoint
CREATE TABLE `cli_session_cleanups` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`runner_id` text,
	`account_id` text,
	`agent_id` text,
	`kind` text NOT NULL,
	`cli_session_id` text,
	`chat_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `cli_session_cleanups_runner_status_idx` ON `cli_session_cleanups` (`runner_id`,`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX `cli_session_cleanups_agent_status_idx` ON `cli_session_cleanups` (`agent_id`,`status`,`created_at`);
