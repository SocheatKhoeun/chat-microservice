-- messages-tg P4e F10 (CHAT_GROUP_ADMIN, flag off by default): ban and restrict group members. Additive only: five
-- nullable columns on conversation_members, no backfill, no existing value changed. Undo: down.sql.
-- AlterTable
ALTER TABLE `conversation_members`
    ADD COLUMN `denied_perms` INTEGER NULL,
    ADD COLUMN `restricted_until` DATETIME(3) NULL,
    ADD COLUMN `banned_at` DATETIME(3) NULL,
    ADD COLUMN `banned_by` VARCHAR(255) NULL,
    ADD COLUMN `banned_until` DATETIME(3) NULL;
