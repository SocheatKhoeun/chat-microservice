-- P3g A8: "mark as unread" by hand, per member (null = not marked). Additive, nullable, no backfill.
ALTER TABLE `conversation_members` ADD COLUMN `marked_unread_at` DATETIME(3) NULL;
