CREATE TABLE `system_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`type` text NOT NULL,
	`category` text NOT NULL,
	`level` text NOT NULL,
	`tool` text NOT NULL,
	`profile` text,
	`account_id` integer,
	`subject` text,
	`run` text,
	`data` text,
	`count` integer DEFAULT 1 NOT NULL,
	`at` integer NOT NULL,
	`last_at` integer NOT NULL,
	CONSTRAINT "system_events_data_json" CHECK("data" IS NULL OR json_valid("data"))
);
--> statement-breakpoint
CREATE INDEX `system_events_by_type_at` ON `system_events` (`type`,`at`);--> statement-breakpoint
CREATE INDEX `system_events_by_level_at` ON `system_events` (`level`,`at`);