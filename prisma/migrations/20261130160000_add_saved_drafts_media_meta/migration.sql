-- messages-telegram P2 (CEO Yes D1-D5, relayed by the PM; localhost/vox only): Saved, Drafts and attachment media
-- metadata. Additive only: two new tables, seven new nullable/defaulted attachment columns; no DROP, no data change.
-- AlterTable
ALTER TABLE `message_attachments` ADD COLUMN `duration_ms` INTEGER NULL,
    ADD COLUMN `height` INTEGER NULL,
    ADD COLUMN `is_voice` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `size` INTEGER NULL,
    ADD COLUMN `thumb_url` VARCHAR(255) NULL,
    ADD COLUMN `waveform` VARBINARY(64) NULL,
    ADD COLUMN `width` INTEGER NULL;

-- CreateTable
CREATE TABLE `message_saves` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_id` VARCHAR(255) NOT NULL,
    `message_id` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `message_saves_user_id_id_idx`(`user_id`, `id`),
    INDEX `message_saves_message_id_idx`(`message_id`),
    UNIQUE INDEX `message_saves_user_id_message_id_key`(`user_id`, `message_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `conversation_drafts` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_id` VARCHAR(255) NOT NULL,
    `conversation_id` INTEGER NOT NULL,
    `topic_id` INTEGER NOT NULL DEFAULT 0,
    `draft_content` TEXT NOT NULL,
    `draft_key` VARCHAR(255) NOT NULL,
    `reply_to_message_id` INTEGER NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `conversation_drafts_conversation_id_idx`(`conversation_id`),
    UNIQUE INDEX `conversation_drafts_user_id_conversation_id_topic_id_key`(`user_id`, `conversation_id`, `topic_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `message_saves` ADD CONSTRAINT `message_saves_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `message_saves` ADD CONSTRAINT `message_saves_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `conversation_drafts` ADD CONSTRAINT `conversation_drafts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `conversation_drafts` ADD CONSTRAINT `conversation_drafts_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

