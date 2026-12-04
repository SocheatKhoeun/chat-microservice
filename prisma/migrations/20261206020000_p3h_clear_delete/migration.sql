-- P3h E3: "delete chat" hides the chat from one member's list until a newer message (nullable, no backfill)
ALTER TABLE `conversation_members` ADD COLUMN `hidden_at` DATETIME(3) NULL;

-- P3h E3: audit of clear history / delete chat (who, when, up to which message; never content)
CREATE TABLE `conversation_clears` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `conversation_id` INTEGER NOT NULL,
    `actor_id` VARCHAR(255) NOT NULL,
    `action` VARCHAR(16) NOT NULL,
    `scope` VARCHAR(8) NOT NULL,
    `up_to_message_id` INTEGER NOT NULL,
    `hidden_count` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `conversation_clears_conversation_id_id_idx`(`conversation_id`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `conversation_clears` ADD CONSTRAINT `conversation_clears_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
