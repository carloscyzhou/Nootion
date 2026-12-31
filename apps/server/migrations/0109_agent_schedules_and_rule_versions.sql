ALTER TABLE `space_agent_settings` ADD `rules_version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `agent_projects` ADD `rules_version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
CREATE TABLE `agent_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL REFERENCES `workspaces`(`id`) ON DELETE CASCADE,
	`owner_user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`project_id` text REFERENCES `agent_projects`(`id`) ON DELETE SET NULL,
	`created_by_type` text NOT NULL,
	`created_by_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`run_at` integer,
	`frequency` text,
	`interval_value` integer DEFAULT 1 NOT NULL,
	`weekdays` text DEFAULT '[]' NOT NULL,
	`month_day` integer DEFAULT 1 NOT NULL,
	`time` text DEFAULT '09:00' NOT NULL,
	`time_zone` text DEFAULT 'UTC' NOT NULL,
	`target_type` text NOT NULL,
	`target_agent_id` text REFERENCES `agents`(`id`) ON DELETE SET NULL,
	`target_chat_id` text REFERENCES `agent_chats`(`id`) ON DELETE SET NULL,
	`target_task_id` text REFERENCES `agent_tasks`(`id`) ON DELETE SET NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`next_run_at` integer,
	`last_run_at` integer,
	`last_run_status` text,
	`last_error` text,
	`run_count` integer DEFAULT 0 NOT NULL,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`max_retries` integer DEFAULT 3 NOT NULL,
	`deferred_until` integer,
	`pending_trigger_key` text,
	`version` integer DEFAULT 1 NOT NULL,
	`paused_at` integer,
	`cancelled_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_schedules_space_status_idx` ON `agent_schedules` (`space_id`, `status`, `next_run_at`);
--> statement-breakpoint
CREATE INDEX `agent_schedules_owner_idx` ON `agent_schedules` (`owner_user_id`, `status`);
--> statement-breakpoint
CREATE INDEX `agent_schedules_due_idx` ON `agent_schedules` (`status`, `next_run_at`);
--> statement-breakpoint
CREATE TABLE `agent_schedule_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text NOT NULL REFERENCES `agent_schedules`(`id`) ON DELETE CASCADE,
	`space_id` text NOT NULL REFERENCES `workspaces`(`id`) ON DELETE CASCADE,
	`trigger_key` text NOT NULL,
	`scheduled_for` integer NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 1 NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`delivery_id` text,
	`summary` text,
	`error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_schedule_runs_schedule_trigger_unique` ON `agent_schedule_runs` (`schedule_id`, `trigger_key`);
--> statement-breakpoint
CREATE INDEX `agent_schedule_runs_schedule_idx` ON `agent_schedule_runs` (`schedule_id`, `started_at`);
--> statement-breakpoint
CREATE INDEX `agent_schedule_runs_space_status_idx` ON `agent_schedule_runs` (`space_id`, `status`);
--> statement-breakpoint
CREATE TABLE `agent_rule_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL REFERENCES `workspaces`(`id`) ON DELETE CASCADE,
	`scope` text NOT NULL,
	`scope_key` text NOT NULL,
	`project_id` text REFERENCES `agent_projects`(`id`) ON DELETE CASCADE,
	`version` integer NOT NULL,
	`previous_version` integer,
	`previous_content` text DEFAULT '' NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`mode` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_user_id` text REFERENCES `users`(`id`) ON DELETE SET NULL,
	`actor_agent_id` text REFERENCES `agents`(`id`) ON DELETE SET NULL,
	`actor_name` text NOT NULL,
	`source_kind` text NOT NULL,
	`source_id` text,
	`source_message_id` text,
	`reason` text DEFAULT '' NOT NULL,
	`restored_from_version` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_rule_versions_scope_ver_unique` ON `agent_rule_versions` (`space_id`, `scope_key`, `version`);
--> statement-breakpoint
CREATE INDEX `agent_rule_versions_lookup_idx` ON `agent_rule_versions` (`space_id`, `scope_key`, `created_at`);
