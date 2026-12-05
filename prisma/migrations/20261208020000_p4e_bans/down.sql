-- Undo of 20261208020000_p4e_bans (run by hand, then delete its row from _prisma_migrations). Lifts every ban and
-- restriction.
ALTER TABLE `conversation_members`
    DROP COLUMN `banned_until`,
    DROP COLUMN `banned_by`,
    DROP COLUMN `banned_at`,
    DROP COLUMN `restricted_until`,
    DROP COLUMN `denied_perms`;
