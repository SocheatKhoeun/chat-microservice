-- Pb1 mentions (CEO Yes 2026-11-30, relayed by the PM): ids + UTF-16 ranges only, never text or names; rows go with
-- their message. One new table + one new member switch (default off); no existing data changes.
CREATE TABLE `message_mentions` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `message_id` INTEGER NOT NULL,
    `conversation_id` INTEGER NOT NULL,
    `mentioned_user_id` VARCHAR(255) NOT NULL,
    `text_offset` INTEGER NOT NULL,
    `text_length` INTEGER NOT NULL,
    `read_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `message_mentions_message_id_mentioned_user_id_text_offset_key`(`message_id`, `mentioned_user_id`, `text_offset`),
    INDEX `message_mentions_mentioned_user_id_read_at_idx`(`mentioned_user_id`, `read_at`),
    INDEX `message_mentions_conversation_id_mentioned_user_id_read_at_m_idx`(`conversation_id`, `mentioned_user_id`, `read_at`, `message_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `message_mentions` ADD CONSTRAINT `message_mentions_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `message_mentions` ADD CONSTRAINT `message_mentions_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `conversation_members` ADD COLUMN `is_mentions_muted` BOOLEAN NOT NULL DEFAULT false;
