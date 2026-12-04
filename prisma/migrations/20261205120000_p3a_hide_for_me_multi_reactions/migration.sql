-- messages-telegram P3a (G's server order 2026-12-05; CEO Yes T7, additive-first): B9 several reactions per user,
-- B7 "delete for me". No row is changed or removed.
--
-- B9: one row per (message, user, emoji). The reaction column becomes utf8mb4_bin first: under utf8mb4_unicode_ci most
-- emoji compare equal (MySQL 8.4: '👍' = '😂' is 1), so a unique on it would refuse a second, different emoji. The new
-- unique is created before the old (message, user) one is dropped, so message_id keeps an index for its foreign key at
-- every step. Every existing row already satisfies the new unique (the old one was stricter).
-- Rollback note: going back to the old unique needs the extra rows per (message, user) removed first.
ALTER TABLE `message_reactions` MODIFY `reaction` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
CREATE UNIQUE INDEX `message_reactions_message_id_user_id_reaction_key` ON `message_reactions`(`message_id`, `user_id`, `reaction`);
DROP INDEX `message_reactions_message_id_user_id_key` ON `message_reactions`;

-- B7: a new table; a row hides one message from one user only.
CREATE TABLE `message_hides` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `message_id` INTEGER NOT NULL,
    `user_id` VARCHAR(255) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `message_hides_message_id_user_id_key`(`message_id`, `user_id`),
    INDEX `message_hides_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `message_hides` ADD CONSTRAINT `message_hides_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `message_hides` ADD CONSTRAINT `message_hides_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
