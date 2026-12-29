ALTER TABLE `agent_tasks` ADD `usage_by` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `token_budget_by` text;--> statement-breakpoint
-- Whoever took a task so far, with 0: how much of the total was theirs isn't known.
UPDATE `agent_tasks` SET `usage_by` = (
  SELECT json_group_object(agent_id, json('{"tokens":0,"costCents":0}'))
  FROM (SELECT DISTINCT agent_id FROM agent_events WHERE task_id = `agent_tasks`.`id` AND event_type IN ('task_claimed', 'task_handoff_accepted') AND agent_id IS NOT NULL)
);
