CREATE TABLE `recording_outcomes` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`rule_id` integer NOT NULL,
	`recording_key` text NOT NULL,
	`meeting_id` integer,
	`kind` text NOT NULL,
	`what` text NOT NULL,
	`attempt` integer NOT NULL,
	`status` text NOT NULL,
	`ref` text,
	`error` text,
	`output` text,
	`prompt_version` text,
	`model` text,
	`tokens` integer,
	`cost` real,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_recording_outcomes_rule_id_recording_rules_id_fk` FOREIGN KEY (`rule_id`) REFERENCES `recording_rules`(`id`),
	CONSTRAINT `recording_outcomes_rule_id_recording_key_kind_what_attempt_unique` UNIQUE(`rule_id`,`recording_key`,`kind`,`what`,`attempt`),
	CONSTRAINT "recording_outcomes_error_json" CHECK("error" IS NULL OR json_valid("error")),
	CONSTRAINT "recording_outcomes_output_json" CHECK("output" IS NULL OR json_valid("output"))
);
--> statement-breakpoint
CREATE TABLE `recording_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`name` text NOT NULL UNIQUE,
	`body` text NOT NULL,
	`enabled` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text NOT NULL,
	CONSTRAINT "recording_rules_body_json" CHECK("body" IS NULL OR json_valid("body"))
);
--> statement-breakpoint
CREATE INDEX `recording_outcomes_by_status` ON `recording_outcomes` (`status`);--> statement-breakpoint
CREATE INDEX `recording_outcomes_by_meeting_id` ON `recording_outcomes` (`meeting_id`);