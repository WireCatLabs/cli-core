ALTER TABLE `tracker_items` ADD `out_of_scope_at` integer;--> statement-breakpoint
CREATE INDEX `tracker_items_out_of_scope` ON `tracker_items` (`account_id`) WHERE out_of_scope_at IS NOT NULL;