-- messages-tg P4e F5/D10 (CHAT_GROUP_ADMIN, flag off by default): slow mode. Additive only: one nullable column on
-- conversations, one on conversation_members, no backfill, no existing value changed. Undo: down.sql.
-- AlterTable
ALTER TABLE `conversations` ADD COLUMN `slow_mode_s` INTEGER NULL;

-- AlterTable
ALTER TABLE `conversation_members` ADD COLUMN `last_sent_at` DATETIME(3) NULL;
