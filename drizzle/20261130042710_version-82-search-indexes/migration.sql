DROP INDEX IF EXISTS `messages_by_sender_identity_id`;--> statement-breakpoint
CREATE INDEX `emails_by_sent_or_received` ON `emails` (coalesce(sent_at, received_at));--> statement-breakpoint
CREATE INDEX `messages_by_sender_identity_id_outgoing_chat_id` ON `messages` (`sender_identity_id`,`outgoing`,`chat_id`);--> statement-breakpoint
CREATE INDEX `messages_by_chat_id_outgoing_sender_identity_id` ON `messages` (`chat_id`,`outgoing`,`sender_identity_id`);--> statement-breakpoint
CREATE INDEX `messages_by_sent_at` ON `messages` (`sent_at`);