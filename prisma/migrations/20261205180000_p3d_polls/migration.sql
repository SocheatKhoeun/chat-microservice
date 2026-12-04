-- messages-telegram P3d (G's server order 2026-12-05; CEO Yes T7, additive only): B23 polls and quizzes.
-- Two new tables, no existing table or row changed. A poll message stays an ordinary text message (readable
-- fallback for old apps); question, options and quiz answer wait encrypted in message_polls.payload.
-- PM 2026-12-05: one vote per user per poll by a unique key (poll_votes_poll_id_user_id_key).
-- CreateTable
CREATE TABLE `message_polls` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `message_id` INTEGER NOT NULL,
    `payload` TEXT NOT NULL,
    `payload_key` VARCHAR(255) NULL,
    `option_count` INTEGER NOT NULL,
    `is_anonymous` BOOLEAN NOT NULL DEFAULT true,
    `allows_multiple` BOOLEAN NOT NULL DEFAULT false,
    `is_quiz` BOOLEAN NOT NULL DEFAULT false,
    `closes_at` DATETIME(3) NULL,
    `closed_at` DATETIME(3) NULL,
    `closed_by` VARCHAR(255) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `message_polls_message_id_key`(`message_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `poll_votes` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `poll_id` INTEGER NOT NULL,
    `user_id` VARCHAR(255) NOT NULL,
    `options` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `poll_votes_user_id_idx`(`user_id`),
    UNIQUE INDEX `poll_votes_poll_id_user_id_key`(`poll_id`, `user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `message_polls` ADD CONSTRAINT `message_polls_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `poll_votes` ADD CONSTRAINT `poll_votes_poll_id_fkey` FOREIGN KEY (`poll_id`) REFERENCES `message_polls`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `poll_votes` ADD CONSTRAINT `poll_votes_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

