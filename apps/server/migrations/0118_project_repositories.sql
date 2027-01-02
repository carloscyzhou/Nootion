ALTER TABLE agent_projects ADD COLUMN repositories text NOT NULL DEFAULT '[]';
--> statement-breakpoint
UPDATE agent_projects SET repositories = json_array(repository) WHERE repository <> '';
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN repository text;
--> statement-breakpoint
ALTER TABLE agent_chats ADD COLUMN repository text;
--> statement-breakpoint
UPDATE agent_tasks SET repository = (SELECT NULLIF(repository, '') FROM agent_projects WHERE id = agent_tasks.project_id)
WHERE project_id IS NOT NULL;
--> statement-breakpoint
UPDATE agent_chats SET repository = (SELECT NULLIF(repository, '') FROM agent_projects WHERE id = agent_chats.project_id)
WHERE project_id IS NOT NULL;
