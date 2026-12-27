-- What was set as limits of one agent, or stopped it for its daily budget, is of no use any more.
UPDATE `agents` SET `paused` = 0, `paused_reason` = NULL WHERE `paused_reason` = 'budget_exceeded';--> statement-breakpoint
UPDATE `agents` SET
  `budget` = json_remove(`budget`, '$.dailyTokenLimit', '$.dailyCostCentsLimit', '$.taskTokenLimit'),
  `overrides` = CASE WHEN json_extract(`overrides`, '$.rules') IS NULL THEN '{}' ELSE json_object('rules', json_extract(`overrides`, '$.rules')) END;--> statement-breakpoint
ALTER TABLE `agents` DROP COLUMN `role`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `max_concurrent_tasks_per_agent`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `max_thread_rounds`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `max_task_messages`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `default_daily_token_budget`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `default_daily_cost_cents_budget`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `default_task_token_budget`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `heartbeat_timeout_sec`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `question_timeout_sec`;--> statement-breakpoint
ALTER TABLE `space_agent_settings` DROP COLUMN `rate_limit_per_minute`;