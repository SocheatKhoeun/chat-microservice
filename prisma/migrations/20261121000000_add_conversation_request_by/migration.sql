-- sec-oms-11b: pending chat request (requester may add no content until accepted)
ALTER TABLE `conversations` ADD COLUMN `request_by` VARCHAR(255) NULL;
