-- AlterTable
ALTER TABLE `messages` ADD COLUMN `topic_id` INTEGER NULL;

-- CreateTable
CREATE TABLE `conversation_topics` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `hash` VARCHAR(255) NOT NULL,
    `conversation_id` INTEGER NOT NULL,
    `name` VARCHAR(128) NOT NULL,
    `emoji` VARCHAR(16) NULL,
    `is_closed` BOOLEAN NOT NULL DEFAULT false,
    `created_by` VARCHAR(255) NOT NULL,
    `status` TINYINT NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `conversation_topics_hash_key`(`hash`),
    INDEX `conversation_topics_conversation_id_status_idx`(`conversation_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;

-- CreateIndex
CREATE INDEX `messages_topic_id_id_idx` ON `messages`(`topic_id`, `id`);

-- AddForeignKey
ALTER TABLE `messages` ADD CONSTRAINT `messages_topic_id_fkey` FOREIGN KEY (`topic_id`) REFERENCES `conversation_topics`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `conversation_topics` ADD CONSTRAINT `conversation_topics_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `conversation_topics` ADD CONSTRAINT `conversation_topics_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

