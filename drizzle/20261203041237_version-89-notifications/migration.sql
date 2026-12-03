CREATE TABLE `notification_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`notification_id` integer NOT NULL,
	`route` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer,
	`error_code` text,
	`sent_at` integer,
	CONSTRAINT `fk_notification_deliveries_notification_id_notifications_id_fk` FOREIGN KEY (`notification_id`) REFERENCES `notifications`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `notification_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`name` text NOT NULL UNIQUE,
	`body` text NOT NULL,
	`enabled` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text NOT NULL,
	CONSTRAINT "notification_rules_body_json" CHECK("body" IS NULL OR json_valid("body"))
);
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`rule` text,
	`event_seq` integer,
	`key` text NOT NULL,
	`level` text NOT NULL,
	`tool` text NOT NULL,
	`profile` text,
	`subject` text,
	`title` text,
	`body` text,
	`created_at` integer NOT NULL,
	`read_at` integer
);
--> statement-breakpoint
CREATE INDEX `notification_deliveries_by_status_next_at` ON `notification_deliveries` (`status`,`next_at`);--> statement-breakpoint
CREATE INDEX `notification_deliveries_by_notification_id` ON `notification_deliveries` (`notification_id`);--> statement-breakpoint
CREATE INDEX `notifications_by_created_at` ON `notifications` (`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_by_rule_subject_created_at` ON `notifications` (`rule`,`subject`,`created_at`);