-- messages-telegram P3b (G's server order 2026-12-05; CEO Yes T7, additive only): B2 a reply may quote part of the
-- replied message's text. Two nullable columns (no default, no row changed; MySQL 8 adds them in place).
-- The quoted text itself is never stored: the range points into the replied message, which stays encrypted.
ALTER TABLE `messages` ADD COLUMN `quote_offset` INTEGER NULL,
    ADD COLUMN `quote_length` INTEGER NULL;
