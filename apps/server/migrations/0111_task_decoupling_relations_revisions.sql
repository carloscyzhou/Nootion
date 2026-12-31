ALTER TABLE agent_tasks ADD COLUMN continuation_mode text NOT NULL DEFAULT 'auto';
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN cli_session_id text;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN cli_session_account text;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN initiator_user_id text REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN dispatcher_agent_id text REFERENCES agents(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN completion_summary text;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN rework_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN current_round integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN rounds text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN revisions text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN source_chat_id text REFERENCES agent_chats(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN share_results integer NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE TABLE agent_task_relations (
  id text PRIMARY KEY NOT NULL,
  space_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  from_task_id text NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  to_task_id text NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  relation_type text NOT NULL,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_by_agent_id text REFERENCES agents(id) ON DELETE SET NULL,
  note text,
  created_at integer NOT NULL DEFAULT (unixepoch('subsec') * 1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_task_relations_unique ON agent_task_relations(from_task_id, to_task_id, relation_type);
--> statement-breakpoint
CREATE INDEX agent_task_relations_from_idx ON agent_task_relations(space_id, from_task_id);
--> statement-breakpoint
CREATE INDEX agent_task_relations_to_idx ON agent_task_relations(space_id, to_task_id);
--> statement-breakpoint
INSERT OR IGNORE INTO agent_task_relations (id, space_id, from_task_id, to_task_id, relation_type, created_at)
SELECT 'pc:' || parent_task_id || ':' || id, space_id, parent_task_id, id, 'parent_child', created_at
FROM agent_tasks
WHERE parent_task_id IS NOT NULL AND parent_task_id != '' AND parent_task_id != id
  AND EXISTS (SELECT 1 FROM agent_tasks p WHERE p.id = agent_tasks.parent_task_id);
--> statement-breakpoint
INSERT OR IGNORE INTO agent_task_relations (id, space_id, from_task_id, to_task_id, relation_type, created_at)
SELECT 'dep:' || t.id || ':' || d.value, t.space_id, t.id, d.value, 'dependency', t.created_at
FROM agent_tasks t, json_each(t.depends_on) d
WHERE json_valid(t.depends_on) AND json_type(t.depends_on) = 'array'
  AND d.type = 'text' AND d.value != '' AND d.value != t.id
  AND EXISTS (SELECT 1 FROM agent_tasks target WHERE target.id = d.value AND target.space_id = t.space_id);
