-- messages-telegram P3c (G's server order 2026-12-05; CEO Yes T7, additive only):
-- B22 silent send: messages.is_silent (NOT NULL DEFAULT false: MySQL 8 adds it instantly, every old row reads false).
-- B21 scheduled send: a new table; a queued message's text, reply, mentions and attachments wait encrypted in
-- payload (same envelope as messages) until send_at, then the row is deleted. No existing row is changed.
-- AlterTable
ALTER TABLE `messages` ADD COLUMN `is_silent` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `scheduled_messages` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `hash` VARCHAR(32) NOT NULL,
    `conversation_id` INTEGER NOT NULL,
    `sender_id` VARCHAR(255) NOT NULL,
    `payload` MEDIUMTEXT NOT NULL,
    `payload_key` VARCHAR(255) NULL,
    `is_silent` BOOLEAN NOT NULL DEFAULT false,
    `send_at` DATETIME(3) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
    `error_code` VARCHAR(64) NULL,
    `claimed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `scheduled_messages_hash_key`(`hash`),
    INDEX `scheduled_messages_status_send_at_idx`(`status`, `send_at`),
    INDEX `scheduled_messages_sender_id_conversation_id_idx`(`sender_id`, `conversation_id`),
    INDEX `scheduled_messages_conversation_id_idx`(`conversation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `scheduled_messages` ADD CONSTRAINT `scheduled_messages_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `scheduled_messages` ADD CONSTRAINT `scheduled_messages_sender_id_fkey` FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

