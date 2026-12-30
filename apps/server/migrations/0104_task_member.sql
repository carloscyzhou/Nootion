ALTER TABLE agent_tasks ADD COLUMN assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
