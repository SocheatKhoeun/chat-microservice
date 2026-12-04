-- messages-telegram P3e (G's server order 2026-12-05; CEO Yes T7, additive only): B20 link previews. One new table;
-- no existing table or row changed. The preview (url, site name, title, description) is fetched by the server only
-- and waits encrypted in payload (the messages envelope). Nothing is fetched unless CHAT_LINK_PREVIEW=on.
-- CreateTable
CREATE TABLE `message_link_previews` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `message_id` INTEGER NOT NULL,
    `payload` TEXT NOT NULL,
    `payload_key` VARCHAR(255) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `message_link_previews_message_id_key`(`message_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `message_link_previews` ADD CONSTRAINT `message_link_previews_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

