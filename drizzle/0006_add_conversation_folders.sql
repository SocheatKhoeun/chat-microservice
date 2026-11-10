CREATE TABLE `conversation_folder_items` (
	`id` int AUTO_INCREMENT NOT NULL,
	`folder_id` int NOT NULL,
	`conversation_id` int NOT NULL,
	`pin_position` int,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `conversation_folder_items_id` PRIMARY KEY(`id`),
	CONSTRAINT `conversation_folder_items_folder_id_conversation_id_key` UNIQUE(`folder_id`,`conversation_id`)
);
--> statement-breakpoint
CREATE TABLE `conversation_folders` (
	`id` int AUTO_INCREMENT NOT NULL,
	`hash` varchar(255) NOT NULL,
	`user_id` varchar(255) NOT NULL,
	`name` varchar(64) NOT NULL,
	`emoji` varchar(16),
	`position` int NOT NULL,
	`status` tinyint NOT NULL DEFAULT 1,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `conversation_folders_id` PRIMARY KEY(`id`),
	CONSTRAINT `conversation_folders_hash_unique` UNIQUE(`hash`)
);
--> statement-breakpoint
ALTER TABLE `conversation_folder_items` ADD CONSTRAINT `conversation_folder_items_folder_id_conversation_folders_id_fk` FOREIGN KEY (`folder_id`) REFERENCES `conversation_folders`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `conversation_folder_items` ADD CONSTRAINT `conversation_folder_items_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `conversation_folders` ADD CONSTRAINT `conversation_folders_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `conversation_folder_items_conversation_id_idx` ON `conversation_folder_items` (`conversation_id`);--> statement-breakpoint
CREATE INDEX `conversation_folders_user_id_status_position_idx` ON `conversation_folders` (`user_id`,`status`,`position`);