-- Plain text now only lives in `message_conent`. Dropping `content` can't be
-- undone, so this aborts while any message still has no encrypted copy. Run
-- `pnpm db:encrypt-messages` first.
DROP PROCEDURE IF EXISTS assert_messages_encrypted;

CREATE PROCEDURE assert_messages_encrypted()
BEGIN
    IF EXISTS (SELECT 1 FROM messages WHERE content IS NOT NULL AND message_conent IS NULL) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Unencrypted messages remain: run db:encrypt-messages first';
    END IF;
END;

CALL assert_messages_encrypted();

DROP PROCEDURE assert_messages_encrypted;

-- AlterTable
ALTER TABLE `messages` DROP COLUMN `content`;
