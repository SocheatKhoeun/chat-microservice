-- Tracks message forwarding. `original_sender_id` is a permanent snapshot of
-- who first sent the message, set when it's forwarded, and kept even if the
-- original message or its conversation is later removed.
--
-- AlterTable
ALTER TABLE `messages`
    ADD COLUMN `original_sender_id` VARCHAR(255) NULL;

-- AddForeignKey
ALTER TABLE `messages` ADD CONSTRAINT `messages_original_sender_id_fkey` FOREIGN KEY (`original_sender_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
