-- messages-tg P4e F3 (CHAT_GROUP_ADMIN, flag off by default): admin rights and member permissions. Additive only:
-- three nullable columns, no backfill, no existing value changed (null = today's behaviour). Undo: down.sql.
-- AlterTable
ALTER TABLE `conversations` ADD COLUMN `member_perms` INTEGER NULL;

-- AlterTable
ALTER TABLE `conversation_members`
    ADD COLUMN `admin_rights` INTEGER NULL,
    ADD COLUMN `promoted_by` VARCHAR(255) NULL;
