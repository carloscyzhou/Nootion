ALTER TABLE agent_chats ADD backup_agent_id text REFERENCES agents(id) ON DELETE SET NULL;
