ALTER TABLE `users` ADD `chat_done_sound` text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE `users` ADD `chat_done_sound_file` text;
--> statement-breakpoint
ALTER TABLE `users` ADD `chat_done_sound_name` text;
