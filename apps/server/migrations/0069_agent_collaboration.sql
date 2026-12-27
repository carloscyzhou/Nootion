CREATE TABLE `space_agent_settings` (
	`space_id` text PRIMARY KEY NOT NULL,
	`max_concurrent_tasks_per_agent` integer DEFAULT 1 NOT NULL,
	`max_thread_rounds` integer DEFAULT 10 NOT NULL,
	`max_task_messages` integer DEFAULT 50 NOT NULL,
	`default_daily_token_budget` integer DEFAULT 1000000 NOT NULL,
	`default_daily_cost_cents_budget` integer DEFAULT 2000 NOT NULL,
	`default_task_token_budget` integer DEFAULT 500000 NOT NULL,
	`allow_worker_subtasks` integer DEFAULT false NOT NULL,
	`heartbeat_timeout_sec` integer DEFAULT 120 NOT NULL,
	`question_timeout_sec` integer DEFAULT 600 NOT NULL,
	`rate_limit_per_minute` integer DEFAULT 60 NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`role` text DEFAULT 'worker' NOT NULL,
	`capabilities` text DEFAULT '[]' NOT NULL,
	`memory_scope` text,
	`status` text DEFAULT 'offline' NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`paused_reason` text,
	`last_heartbeat_at` integer,
	`current_task_id` text,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`revoked_at` integer,
	`budget` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_token_hash_unique` ON `agents` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agents_space_idx` ON `agents` (`space_id`,`status`);--> statement-breakpoint
CREATE INDEX `agents_owner_idx` ON `agents` (`owner_user_id`);--> statement-breakpoint
CREATE TABLE `agent_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'todo' NOT NULL,
	`assignee_agent_id` text,
	`reviewer_agent_id` text,
	`last_submitted_by_agent_id` text,
	`pending_handoff_to_agent_id` text,
	`created_by_type` text NOT NULL,
	`created_by_id` text NOT NULL,
	`parent_task_id` text,
	`related_page_ids` text DEFAULT '[]' NOT NULL,
	`required_capabilities` text DEFAULT '[]' NOT NULL,
	`acceptance_criteria` text DEFAULT '' NOT NULL,
	`depends_on` text DEFAULT '[]' NOT NULL,
	`branch` text,
	`worktree` text,
	`pr_url` text,
	`test_result` text,
	`result_summary` text,
	`progress_note` text,
	`progress_percent` integer,
	`blocked_reason` text,
	`handoff_note` text,
	`priority` text DEFAULT 'medium' NOT NULL,
	`deadline` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`tokens_used` integer DEFAULT 0 NOT NULL,
	`cost_cents_used` integer DEFAULT 0 NOT NULL,
	`token_budget` integer,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`claimed_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assignee_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`reviewer_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`last_submitted_by_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pending_handoff_to_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_tasks_space_status_idx` ON `agent_tasks` (`space_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_tasks_assignee_idx` ON `agent_tasks` (`assignee_agent_id`,`status`);--> statement-breakpoint
CREATE TABLE `agent_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`space_id` text NOT NULL,
	`task_id` text,
	`thread_id` text NOT NULL,
	`from_type` text NOT NULL,
	`from_agent_id` text,
	`from_user_id` text,
	`to_agent_id` text,
	`kind` text DEFAULT 'message' NOT NULL,
	`body` text NOT NULL,
	`attachment_url` text,
	`reply_to_id` text,
	`mentions` text DEFAULT '[]' NOT NULL,
	`round` integer DEFAULT 1 NOT NULL,
	`page_id` text,
	`comment_thread_id` text,
	`answered_at` integer,
	`read_by` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `agent_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`from_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`to_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_messages_seq_unique` ON `agent_messages` (`seq`);--> statement-breakpoint
CREATE INDEX `agent_messages_space_seq_idx` ON `agent_messages` (`space_id`,`seq`);--> statement-breakpoint
CREATE INDEX `agent_messages_task_idx` ON `agent_messages` (`task_id`,`seq`);--> statement-breakpoint
CREATE INDEX `agent_messages_thread_idx` ON `agent_messages` (`thread_id`,`seq`);--> statement-breakpoint
CREATE INDEX `agent_messages_to_idx` ON `agent_messages` (`to_agent_id`,`seq`);--> statement-breakpoint
CREATE TABLE `agent_events` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`agent_id` text,
	`actor_user_id` text,
	`task_id` text,
	`event_type` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_events_space_created_idx` ON `agent_events` (`space_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_events_task_idx` ON `agent_events` (`task_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_events_agent_idx` ON `agent_events` (`agent_id`,`created_at`);--> statement-breakpoint
CREATE TRIGGER `agent_events_no_update`
BEFORE UPDATE ON `agent_events`
BEGIN
	SELECT RAISE(ABORT, 'agent_events is append-only and cannot be modified');
END;
--> statement-breakpoint
CREATE TRIGGER `agent_events_no_delete`
BEFORE DELETE ON `agent_events`
WHEN (SELECT 1 FROM `workspaces` WHERE `id` = OLD.`space_id`) IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'agent_events is append-only and cannot be deleted');
END;
--> statement-breakpoint
CREATE TABLE `agent_idempotency_keys` (
	`space_id` text NOT NULL,
	`actor_key` text NOT NULL,
	`tool_name` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`response_json` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`space_id`, `actor_key`, `tool_name`, `idempotency_key`),
	FOREIGN KEY (`space_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_idempotency_created_idx` ON `agent_idempotency_keys` (`created_at`);
