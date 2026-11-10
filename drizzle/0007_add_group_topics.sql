CREATE TABLE `conversation_topics` (
	`id` int AUTO_INCREMENT NOT NULL,
	`hash` varchar(255) NOT NULL,
	`conversation_id` int NOT NULL,
	`name` varchar(128) NOT NULL,
	`emoji` varchar(16),
	`is_closed` boolean NOT NULL DEFAULT false,
	`created_by` varchar(255) NOT NULL,
	`status` tinyint NOT NULL DEFAULT 1,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `conversation_topics_id` PRIMARY KEY(`id`),
	CONSTRAINT `conversation_topics_hash_unique` UNIQUE(`hash`)
);
--> statement-breakpoint
ALTER TABLE `messages` ADD `topic_id` int;--> statement-breakpoint
ALTER TABLE `conversation_topics` ADD CONSTRAINT `conversation_topics_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `conversation_topics` ADD CONSTRAINT `conversation_topics_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `conversation_topics_conversation_id_status_idx` ON `conversation_topics` (`conversation_id`,`status`);--> statement-breakpoint
ALTER TABLE `messages` ADD CONSTRAINT `messages_topic_id_conversation_topics_id_fk` FOREIGN KEY (`topic_id`) REFERENCES `conversation_topics`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `messages_topic_id_id_idx` ON `messages` (`topic_id`,`id`);