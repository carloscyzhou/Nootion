ALTER TABLE `runner_accounts` ADD `proxy_protocol` text;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `proxy_host` text;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `proxy_port` integer;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `proxy_username` text;
--> statement-breakpoint
ALTER TABLE `runner_accounts` ADD `proxy_password` text;
