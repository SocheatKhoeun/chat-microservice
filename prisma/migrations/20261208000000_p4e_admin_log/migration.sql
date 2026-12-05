-- messages-tg P4e F9 (CHAT_GROUP_ADMIN, flag off by default): the group admin log. Additive only: one new table,
-- no existing table or row changed. Rows hold ids and old/new values, never message text. Undo: down.sql.
-- CreateTable
CREATE TABLE `conversation_admin_log` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `conversation_id` INTEGER NOT NULL,
    `actor_id` VARCHAR(255) NOT NULL,
    `action` VARCHAR(32) NOT NULL,
    `target_user_id` VARCHAR(255) NULL,
    `details` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `conversation_admin_log_conversation_id_id_idx`(`conversation_id`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `conversation_admin_log` ADD CONSTRAINT `conversation_admin_log_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
