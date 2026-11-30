-- sec-chat-token (b): per-client server-only login + optional source-IP allow-list (default OFF / none)
ALTER TABLE `oauth_clients` ADD COLUMN `login_server_only` BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE `oauth_clients` ADD COLUMN `server_ip_allowlist` VARCHAR(1024) NULL;
