-- P3j B25: a shared officer contact: only the officer's chat id (nullable, no backfill; never a name, phone or id number)
ALTER TABLE `messages` ADD COLUMN `contact_user_id` VARCHAR(255) NULL;
