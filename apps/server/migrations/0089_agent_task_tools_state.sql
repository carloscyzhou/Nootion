ALTER TABLE `agent_task_tools` ADD `status` text;--> statement-breakpoint
ALTER TABLE `agent_task_tools` ADD `exit_code` integer;--> statement-breakpoint
ALTER TABLE `agent_task_tools` ADD `output_state` text;--> statement-breakpoint
ALTER TABLE `agent_task_tools` ADD `status_reason` text;--> statement-breakpoint
UPDATE `agent_task_tools` SET `status` = CASE WHEN `ok` = 1 THEN 'success' WHEN `ok` = 0 THEN 'error' ELSE 'interrupted' END, `status_reason` = CASE WHEN `ok` IS NULL THEN 'stale_repaired' ELSE NULL END, `output_state` = CASE WHEN `output` IS NOT NULL AND `output` != '' THEN 'captured' WHEN `ok` IS NULL THEN 'uncollected' ELSE 'empty' END WHERE `status` IS NULL;
