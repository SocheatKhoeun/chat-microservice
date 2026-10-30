-- Encrypted copy of `content`. `message_key` is the per-message key, wrapped
-- by MESSAGE_ENCRYPTION_KEY. Rows sent before this stay NULL and read `content`.
--
-- AlterTable
ALTER TABLE `messages`
    ADD COLUMN `message_conent` TEXT NULL,
    ADD COLUMN `message_key` VARCHAR(255) NULL;
