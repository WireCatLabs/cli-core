DROP INDEX IF EXISTS `messages_by_sender_identity_id`;--> statement-breakpoint
CREATE INDEX `messages_by_sender_identity_id_outgoing_chat_id` ON `messages` (`sender_identity_id`,`outgoing`,`chat_id`);