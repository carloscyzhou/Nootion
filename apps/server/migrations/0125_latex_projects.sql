CREATE TABLE `latex_projects` (
	`page_id` text PRIMARY KEY NOT NULL REFERENCES `pages`(`id`) ON DELETE cascade,
	`main_file` text DEFAULT 'main.tex' NOT NULL,
	`compiler` text DEFAULT 'pdflatex' NOT NULL,
	`auto_compile` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `latex_files` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL REFERENCES `pages`(`id`) ON DELETE cascade,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`content` text,
	`file_id` text,
	`mime_type` text,
	`size` integer DEFAULT 0 NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_by` text REFERENCES `users`(`id`) ON DELETE set null,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `latex_files_path_unique` ON `latex_files` (`page_id`,`path`);
--> statement-breakpoint
CREATE TABLE `latex_compiles` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL REFERENCES `pages`(`id`) ON DELETE cascade,
	`status` text NOT NULL,
	`compiler` text NOT NULL,
	`main_file` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`errors` text NOT NULL,
	`warnings` text NOT NULL,
	`log` text NOT NULL,
	`pdf_file_id` text,
	`pdf_size` integer,
	`synctex_file_id` text,
	`created_by` text REFERENCES `users`(`id`) ON DELETE set null,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `latex_compiles_page_idx` ON `latex_compiles` (`page_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `latex_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL REFERENCES `pages`(`id`) ON DELETE cascade,
	`files` blob NOT NULL,
	`hash` text NOT NULL,
	`file_count` integer NOT NULL,
	`file_ids` text NOT NULL,
	`main_file` text NOT NULL,
	`compiler` text NOT NULL,
	`change` text NOT NULL,
	`author_id` text REFERENCES `users`(`id`) ON DELETE set null,
	`agent` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `latex_snapshots_page_idx` ON `latex_snapshots` (`page_id`,`created_at`);
