CREATE TABLE `organization_merges` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`organization_id` integer NOT NULL,
	`merged_id` integer NOT NULL,
	`method` text NOT NULL,
	`reason` text NOT NULL,
	`evidence` text,
	`moved` text NOT NULL,
	`author` text NOT NULL,
	`undone_at` integer,
	`undone_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_organization_merges_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`),
	CONSTRAINT `fk_organization_merges_merged_id_organizations_id_fk` FOREIGN KEY (`merged_id`) REFERENCES `organizations`(`id`),
	CONSTRAINT "organization_merges_evidence_json" CHECK("evidence" IS NULL OR json_valid("evidence")),
	CONSTRAINT "organization_merges_moved_json" CHECK("moved" IS NULL OR json_valid("moved"))
);
--> statement-breakpoint
CREATE INDEX `organization_merges_by_organization_id` ON `organization_merges` (`organization_id`);--> statement-breakpoint
CREATE INDEX `organization_merges_by_merged_id` ON `organization_merges` (`merged_id`);