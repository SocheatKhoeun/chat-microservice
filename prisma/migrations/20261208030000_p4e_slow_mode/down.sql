-- Undo of 20261208030000_p4e_slow_mode (run by hand, then delete its row from _prisma_migrations). Turns slow mode off
-- in every group.
ALTER TABLE `conversation_members` DROP COLUMN `last_sent_at`;
ALTER TABLE `conversations` DROP COLUMN `slow_mode_s`;
