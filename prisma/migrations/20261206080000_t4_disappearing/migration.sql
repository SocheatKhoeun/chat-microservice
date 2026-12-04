-- T4 disappearing messages (direct chats only; additive, nullable, no backfill)
ALTER TABLE `conversations`
    ADD COLUMN `disappear_after_s` INTEGER NULL,
    ADD COLUMN `disappear_set_by` VARCHAR(255) NULL,
    ADD COLUMN `disappear_set_at` DATETIME(3) NULL;

ALTER TABLE `messages`
    ADD COLUMN `expires_at` DATETIME(3) NULL,
    ADD COLUMN `erased_at` DATETIME(3) NULL;

-- the expiry job's probe: WHERE expires_at <= now ORDER BY expires_at LIMIT n
CREATE INDEX `messages_expires_at_idx` ON `messages`(`expires_at`);
