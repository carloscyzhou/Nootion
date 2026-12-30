ALTER TABLE `agent_identities` ADD `account_fingerprint` text;
--> statement-breakpoint
CREATE INDEX `agent_identities_account_fp_idx` ON `agent_identities` (`owner_user_id`, `kind`, `account_fingerprint`);
