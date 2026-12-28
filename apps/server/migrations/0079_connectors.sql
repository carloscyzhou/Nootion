CREATE TABLE `connectors` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`name` text NOT NULL,
	`secret` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`state` text DEFAULT 'signin' NOT NULL,
	`error` text DEFAULT '' NOT NULL,
	`tools` text DEFAULT '[]' NOT NULL,
	`tools_off` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `connectors_owner_idx` ON `connectors` (`owner_user_id`);