ALTER TABLE `oauth_clients` ADD `login_server_only` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `oauth_clients` ADD `server_ip_allowlist` varchar(1024);