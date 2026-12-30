CREATE TABLE agent_task_chats (
  task_id text NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  chat_id text NOT NULL REFERENCES agent_chats(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  reviewing integer NOT NULL DEFAULT 0,
  PRIMARY KEY(task_id, chat_id)
);
--> statement-breakpoint
CREATE INDEX task_chats_chat_idx ON agent_task_chats(chat_id);
--> statement-breakpoint
INSERT INTO agent_task_chats(task_id, chat_id, message_id, reviewing)
SELECT t.id, c.id, m.id, CASE WHEN t.reviewer_agent_id IS NULL OR t.reviewer_agent_id = c.agent_id THEN 1 ELSE 0 END
FROM agent_tasks t JOIN agent_messages m ON m.id = t.chat_message_id
JOIN agent_chats c ON m.thread_id = 'chat:' || c.id AND c.space_id = t.space_id AND c.owner_user_id = t.owner_user_id;
