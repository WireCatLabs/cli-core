CREATE TABLE `code_change_files` (
	`change_id` integer NOT NULL,
	`path` text NOT NULL,
	`position` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`old_path` text,
	`status` text NOT NULL,
	`additions` integer,
	`deletions` integer,
	`read_at` integer NOT NULL,
	CONSTRAINT `code_change_files_pk` PRIMARY KEY(`change_id`, `path`),
	CONSTRAINT `fk_code_change_files_change_id_code_changes_id_fk` FOREIGN KEY (`change_id`) REFERENCES `code_changes`(`id`),
	CONSTRAINT `fk_code_change_files_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`)
);
--> statement-breakpoint
CREATE TABLE `code_change_revisions` (
	`change_id` integer NOT NULL,
	`revision_external_id` text NOT NULL,
	`position` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`revision_id` integer,
	`landed_external_id` text,
	`landed_by` text,
	`read_at` integer NOT NULL,
	CONSTRAINT `code_change_revisions_pk` PRIMARY KEY(`change_id`, `revision_external_id`),
	CONSTRAINT `fk_code_change_revisions_change_id_code_changes_id_fk` FOREIGN KEY (`change_id`) REFERENCES `code_changes`(`id`),
	CONSTRAINT `fk_code_change_revisions_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_change_revisions_revision_id_code_revisions_id_fk` FOREIGN KEY (`revision_id`) REFERENCES `code_revisions`(`id`)
);
--> statement-breakpoint
CREATE TABLE `code_changes` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`node_id` text,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`title_folded` text NOT NULL,
	`body` text,
	`normalized_text` text NOT NULL,
	`status` text NOT NULL,
	`draft` integer DEFAULT 0 NOT NULL,
	`merge_method` text,
	`review_decision` text,
	`author_identity_id` integer,
	`source_ref` text,
	`source_repository_external_id` text,
	`source_revision_external_id` text,
	`target_ref` text,
	`target_revision_external_id` text,
	`merge_revision_external_id` text,
	`merged_by_identity_id` integer,
	`external_created_at` integer NOT NULL,
	`external_updated_at` integer NOT NULL,
	`first_review_at` integer,
	`approved_at` integer,
	`merged_at` integer,
	`closed_at` integer,
	`additions` integer,
	`deletions` integer,
	`files_count` integer,
	`files_status` text DEFAULT 'none' NOT NULL,
	`revisions_count` integer,
	`revisions_status` text DEFAULT 'none' NOT NULL,
	`read_at` integer,
	`reviews_read_at` integer,
	`agent` text,
	`agent_model` text,
	`agent_evidence` text,
	`url` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_changes_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_changes_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_changes_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `fk_code_changes_merged_by_identity_id_code_identities_id_fk` FOREIGN KEY (`merged_by_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `code_changes_account_id_external_id_unique` UNIQUE(`account_id`,`external_id`),
	CONSTRAINT `code_changes_repository_id_number_unique` UNIQUE(`repository_id`,`number`),
	CONSTRAINT "code_changes_agent_evidence_json" CHECK("agent_evidence" IS NULL OR json_valid("agent_evidence")),
	CONSTRAINT "code_changes_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_comments` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`kind` text NOT NULL,
	`external_id` text NOT NULL,
	`commentable_type` text NOT NULL,
	`commentable_external_id` text NOT NULL,
	`commentable_id` integer,
	`review_id` integer,
	`thread_external_id` text,
	`reply_to_external_id` text,
	`author_identity_id` integer,
	`body` text NOT NULL,
	`normalized_text` text NOT NULL,
	`path` text,
	`side` text,
	`line` integer,
	`start_line` integer,
	`original_line` integer,
	`revision_external_id` text,
	`original_revision_external_id` text,
	`outdated` integer,
	`url` text,
	`external_created_at` integer NOT NULL,
	`external_updated_at` integer,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_comments_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_comments_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_comments_review_id_code_reviews_id_fk` FOREIGN KEY (`review_id`) REFERENCES `code_reviews`(`id`),
	CONSTRAINT `fk_code_comments_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `code_comments_account_id_kind_external_id_unique` UNIQUE(`account_id`,`kind`,`external_id`),
	CONSTRAINT "code_comments_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_identities` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`kind` text NOT NULL,
	`login` text,
	`login_folded` text,
	`name` text,
	`email` text,
	`url` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_code_identities_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `code_identities_account_id_external_id_unique` UNIQUE(`account_id`,`external_id`),
	CONSTRAINT "code_identities_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_mention_pending` (
	`id` integer PRIMARY KEY,
	`source_type` text NOT NULL,
	`source_id` integer NOT NULL,
	CONSTRAINT `code_mention_pending_source_type_source_id_unique` UNIQUE(`source_type`,`source_id`)
);
--> statement-breakpoint
CREATE TABLE `code_ref_heads` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`ref_id` integer NOT NULL,
	`revision_external_id` text NOT NULL,
	`revision_id` integer,
	`observed_at` integer NOT NULL,
	`ended_at` integer,
	`forced` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_code_ref_heads_ref_id_code_refs_id_fk` FOREIGN KEY (`ref_id`) REFERENCES `code_refs`(`id`),
	CONSTRAINT `fk_code_ref_heads_revision_id_code_revisions_id_fk` FOREIGN KEY (`revision_id`) REFERENCES `code_revisions`(`id`)
);
--> statement-breakpoint
CREATE TABLE `code_refs` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_refs_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_refs_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `code_refs_repository_id_external_id_unique` UNIQUE(`repository_id`,`external_id`)
);
--> statement-breakpoint
CREATE TABLE `code_relations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`kind` text NOT NULL,
	`from_type` text NOT NULL,
	`from_id` integer NOT NULL,
	`to_type` text NOT NULL,
	`target_external_ref` text NOT NULL,
	`to_id` integer,
	`method` text NOT NULL,
	`confidence` real NOT NULL,
	`author` text NOT NULL,
	`evidence` text,
	`external_created_at` integer,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_relations_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `code_relations_from_type_from_id_kind_to_type_target_external_ref_unique` UNIQUE(`from_type`,`from_id`,`kind`,`to_type`,`target_external_ref`)
);
--> statement-breakpoint
CREATE TABLE `code_releases` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`tag_name` text NOT NULL,
	`name` text,
	`body` text,
	`normalized_text` text NOT NULL,
	`target_revision_external_id` text,
	`author_identity_id` integer,
	`prerelease` integer DEFAULT 0 NOT NULL,
	`published_at` integer,
	`external_created_at` integer,
	`revisions_status` text DEFAULT 'none' NOT NULL,
	`url` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_releases_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_releases_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_releases_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `code_releases_account_id_external_id_unique` UNIQUE(`account_id`,`external_id`),
	CONSTRAINT `code_releases_repository_id_tag_name_unique` UNIQUE(`repository_id`,`tag_name`),
	CONSTRAINT "code_releases_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_repositories` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`provider` text NOT NULL,
	`external_id` text NOT NULL,
	`node_id` text,
	`host` text NOT NULL,
	`full_name` text NOT NULL,
	`full_name_folded` text NOT NULL,
	`vcs` text NOT NULL,
	`default_ref` text,
	`visibility` text,
	`archived` integer DEFAULT 0 NOT NULL,
	`fork_of_external_id` text,
	`description` text,
	`normalized_text` text NOT NULL,
	`language` text,
	`license` text,
	`url` text,
	`external_created_at` integer,
	`external_updated_at` integer,
	`pushed_at` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`status_changed_at` integer,
	`backfill_from` integer,
	`backfill_done_at` integer,
	`clone_head_external_id` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_repositories_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `code_repositories_account_id_external_id_unique` UNIQUE(`account_id`,`external_id`),
	CONSTRAINT "code_repositories_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`change_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`author_identity_id` integer,
	`status` text NOT NULL,
	`body` text,
	`normalized_text` text NOT NULL,
	`revision_external_id` text,
	`submitted_at` integer,
	`url` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_reviews_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_reviews_change_id_code_changes_id_fk` FOREIGN KEY (`change_id`) REFERENCES `code_changes`(`id`),
	CONSTRAINT `fk_code_reviews_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `code_reviews_account_id_external_id_unique` UNIQUE(`account_id`,`external_id`),
	CONSTRAINT "code_reviews_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_revision_files` (
	`revision_id` integer NOT NULL,
	`position` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`path` text NOT NULL,
	`old_path` text,
	`status` text NOT NULL,
	`additions` integer,
	`deletions` integer,
	`committed_at` integer NOT NULL,
	`author_identity_id` integer,
	CONSTRAINT `code_revision_files_pk` PRIMARY KEY(`revision_id`, `position`),
	CONSTRAINT `fk_code_revision_files_revision_id_code_revisions_id_fk` FOREIGN KEY (`revision_id`) REFERENCES `code_revisions`(`id`),
	CONSTRAINT `fk_code_revision_files_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_revision_files_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`)
);
--> statement-breakpoint
CREATE TABLE `code_revision_parents` (
	`revision_id` integer NOT NULL,
	`position` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`parent_external_id` text NOT NULL,
	`parent_id` integer,
	`boundary_at` integer,
	CONSTRAINT `code_revision_parents_pk` PRIMARY KEY(`revision_id`, `position`),
	CONSTRAINT `fk_code_revision_parents_revision_id_code_revisions_id_fk` FOREIGN KEY (`revision_id`) REFERENCES `code_revisions`(`id`),
	CONSTRAINT `fk_code_revision_parents_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_revision_parents_parent_id_code_revisions_id_fk` FOREIGN KEY (`parent_id`) REFERENCES `code_revisions`(`id`)
);
--> statement-breakpoint
CREATE TABLE `code_revisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`external_id` text NOT NULL,
	`author_identity_id` integer,
	`author_name` text,
	`author_email` text,
	`authored_at` integer,
	`committer_identity_id` integer,
	`committer_name` text,
	`committer_email` text,
	`committed_at` integer NOT NULL,
	`title` text NOT NULL,
	`title_folded` text NOT NULL,
	`body` text,
	`normalized_text` text NOT NULL,
	`additions` integer,
	`deletions` integer,
	`files_count` integer,
	`files_status` text DEFAULT 'none' NOT NULL,
	`files_source` text,
	`generation` integer,
	`agent` text,
	`agent_model` text,
	`agent_evidence` text,
	`unreachable_at` integer,
	`files_queued` integer DEFAULT 0 NOT NULL,
	`url` text,
	`metadata` text,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_code_revisions_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_revisions_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `fk_code_revisions_author_identity_id_code_identities_id_fk` FOREIGN KEY (`author_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `fk_code_revisions_committer_identity_id_code_identities_id_fk` FOREIGN KEY (`committer_identity_id`) REFERENCES `code_identities`(`id`),
	CONSTRAINT `code_revisions_repository_id_external_id_unique` UNIQUE(`repository_id`,`external_id`),
	CONSTRAINT "code_revisions_agent_evidence_json" CHECK("agent_evidence" IS NULL OR json_valid("agent_evidence")),
	CONSTRAINT "code_revisions_metadata_json" CHECK("metadata" IS NULL OR json_valid("metadata"))
);
--> statement-breakpoint
CREATE TABLE `code_sync_queue` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`account_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`task` text NOT NULL,
	`external_id` text NOT NULL,
	`priority` integer NOT NULL,
	`part` text,
	`page` text,
	`part_started_at` integer,
	`resets` integer DEFAULT 0 NOT NULL,
	`order_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`given_up_at` integer,
	`error` text,
	`queued_at` integer NOT NULL,
	CONSTRAINT `fk_code_sync_queue_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`),
	CONSTRAINT `fk_code_sync_queue_repository_id_code_repositories_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `code_repositories`(`id`),
	CONSTRAINT `code_sync_queue_account_id_repository_id_task_external_id_unique` UNIQUE(`account_id`,`repository_id`,`task`,`external_id`)
);
--> statement-breakpoint
CREATE INDEX `code_change_files_by_path` ON `code_change_files` (`repository_id`,`path`);--> statement-breakpoint
CREATE INDEX `code_change_revisions_by_sha` ON `code_change_revisions` (`repository_id`,`revision_external_id`);--> statement-breakpoint
CREATE INDEX `code_change_revisions_by_landed` ON `code_change_revisions` (`repository_id`,`landed_external_id`) WHERE landed_external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_change_revisions_by_revision` ON `code_change_revisions` (`revision_id`);--> statement-breakpoint
CREATE INDEX `code_changes_by_status` ON `code_changes` (`repository_id`,`status`,"external_updated_at" desc);--> statement-breakpoint
CREATE INDEX `code_changes_by_author` ON `code_changes` (`author_identity_id`,`external_created_at`);--> statement-breakpoint
CREATE INDEX `code_changes_by_merger` ON `code_changes` (`merged_by_identity_id`);--> statement-breakpoint
CREATE INDEX `code_changes_by_agent` ON `code_changes` (`account_id`,`agent`,`external_created_at`) WHERE agent IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_changes_by_merged` ON `code_changes` (`account_id`,`merged_at`) WHERE merged_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_changes_by_merge_revision` ON `code_changes` (`repository_id`,`merge_revision_external_id`) WHERE merge_revision_external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_comments_by_parent` ON `code_comments` (`commentable_type`,`commentable_id`,`external_created_at`);--> statement-breakpoint
CREATE INDEX `code_comments_unresolved` ON `code_comments` (`account_id`,`commentable_type`,`commentable_external_id`) WHERE commentable_id IS NULL;--> statement-breakpoint
CREATE INDEX `code_comments_by_repository` ON `code_comments` (`repository_id`,`external_created_at`);--> statement-breakpoint
CREATE INDEX `code_comments_by_path` ON `code_comments` (`repository_id`,`path`,`external_created_at`) WHERE path IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_comments_by_review` ON `code_comments` (`review_id`);--> statement-breakpoint
CREATE INDEX `code_comments_by_author` ON `code_comments` (`author_identity_id`,`external_created_at`);--> statement-breakpoint
CREATE INDEX `code_identities_by_login` ON `code_identities` (`account_id`,`login_folded`);--> statement-breakpoint
CREATE INDEX `code_identities_by_email` ON `code_identities` (`email`) WHERE email IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_ref_heads_by_ref` ON `code_ref_heads` (`ref_id`,"observed_at" desc);--> statement-breakpoint
CREATE UNIQUE INDEX `code_ref_heads_current` ON `code_ref_heads` (`ref_id`) WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX `code_ref_heads_by_revision` ON `code_ref_heads` (`revision_id`);--> statement-breakpoint
CREATE INDEX `code_ref_heads_unresolved` ON `code_ref_heads` (`revision_external_id`) WHERE revision_id IS NULL;--> statement-breakpoint
CREATE INDEX `code_refs_by_account` ON `code_refs` (`account_id`);--> statement-breakpoint
CREATE INDEX `code_relations_by_account` ON `code_relations` (`account_id`);--> statement-breakpoint
CREATE INDEX `code_relations_by_target` ON `code_relations` (`to_type`,`to_id`,`kind`);--> statement-breakpoint
CREATE INDEX `code_relations_unresolved` ON `code_relations` (`account_id`,`to_type`,`target_external_ref`) WHERE to_id IS NULL;--> statement-breakpoint
CREATE INDEX `code_releases_by_time` ON `code_releases` (`repository_id`,"published_at" desc);--> statement-breakpoint
CREATE INDEX `code_releases_by_author` ON `code_releases` (`author_identity_id`);--> statement-breakpoint
CREATE INDEX `code_repositories_by_name` ON `code_repositories` (`account_id`,`full_name_folded`);--> statement-breakpoint
CREATE INDEX `code_reviews_by_change` ON `code_reviews` (`change_id`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `code_reviews_by_author` ON `code_reviews` (`author_identity_id`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `code_revision_files_by_path` ON `code_revision_files` (`repository_id`,`path`,"committed_at" desc,`author_identity_id`,`revision_id`);--> statement-breakpoint
CREATE INDEX `code_revision_files_by_author` ON `code_revision_files` (`author_identity_id`);--> statement-breakpoint
CREATE INDEX `code_revision_parents_by_parent` ON `code_revision_parents` (`parent_id`);--> statement-breakpoint
CREATE INDEX `code_revision_parents_by_sha` ON `code_revision_parents` (`repository_id`,`parent_external_id`);--> statement-breakpoint
CREATE INDEX `code_revision_parents_unresolved` ON `code_revision_parents` (`repository_id`) WHERE parent_id IS NULL AND boundary_at IS NULL;--> statement-breakpoint
CREATE INDEX `code_revisions_by_account` ON `code_revisions` (`account_id`);--> statement-breakpoint
CREATE INDEX `code_revisions_by_time` ON `code_revisions` (`repository_id`,"committed_at" desc);--> statement-breakpoint
CREATE INDEX `code_revisions_by_author` ON `code_revisions` (`author_identity_id`,`committed_at`);--> statement-breakpoint
CREATE INDEX `code_revisions_by_committer` ON `code_revisions` (`committer_identity_id`);--> statement-breakpoint
CREATE INDEX `code_revisions_by_agent` ON `code_revisions` (`account_id`,`agent`,`committed_at`) WHERE agent IS NOT NULL;--> statement-breakpoint
CREATE INDEX `code_sync_queue_next` ON `code_sync_queue` (`account_id`,`priority`,"order_at" desc,`id`) WHERE given_up_at IS NULL;--> statement-breakpoint
CREATE INDEX `code_sync_queue_by_repository` ON `code_sync_queue` (`repository_id`);