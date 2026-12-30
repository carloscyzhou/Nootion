ALTER TABLE `runner_accounts` ADD `environment` text NOT NULL DEFAULT 'isolated';
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `clear_on_delete` integer NOT NULL DEFAULT 0;
