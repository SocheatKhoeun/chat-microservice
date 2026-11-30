-- sec-oms-11d: per-client switch; ON -> first chat contact only via the trusted server routes (default OFF)
ALTER TABLE `oauth_clients` ADD COLUMN `first_contact_server_only` BOOLEAN NOT NULL DEFAULT false;
