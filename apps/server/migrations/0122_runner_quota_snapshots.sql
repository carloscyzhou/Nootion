CREATE TABLE `runner_quota_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`account_id` text,
	`window_name` text DEFAULT '' NOT NULL,
	`window_minutes` integer,
	`left_percent` integer NOT NULL,
	`recorded_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `runner_quota_snapshots_agent_time_idx` ON `runner_quota_snapshots` (`agent_id`,`recorded_at`);
--> statement-breakpoint
CREATE INDEX `runner_quota_snapshots_agent_window_idx` ON `runner_quota_snapshots` (`agent_id`,`window_name`,`window_minutes`,`recorded_at`);
