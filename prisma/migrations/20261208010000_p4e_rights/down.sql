-- Undo of 20261208010000_p4e_rights (run by hand, then delete its row from _prisma_migrations). Loses the settings.
ALTER TABLE `conversation_members` DROP COLUMN `promoted_by`, DROP COLUMN `admin_rights`;
ALTER TABLE `conversations` DROP COLUMN `member_perms`;
