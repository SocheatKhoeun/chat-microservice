-- chat-attachment-file-name: the display name of an attachment (additive, nullable; older rows derive it from file_url)
ALTER TABLE `message_attachments` ADD COLUMN `file_name` VARCHAR(255) NULL;
