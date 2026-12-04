-- messages-tg-t3-stickers (CEO Yes T3 2026-12-05; PM approved this migration for local/vox): sticker packs.
-- Additive only: two new tables and one nullable column on messages (no backfill, no existing row changed). A sticker
-- message stays a text message whose content is the sticker's emoji (readable fallback for old apps); it points at
-- its sticker by messages.sticker_id. Packs and stickers are never hard-deleted (ON DELETE RESTRICT).
-- CreateTable
CREATE TABLE `sticker_packs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `hash` VARCHAR(32) NOT NULL,
    `scope` ENUM('oms', 'org') NOT NULL,
    `org_id` VARCHAR(64) NULL,
    `name_km` VARCHAR(80) NOT NULL,
    `name_en` VARCHAR(80) NOT NULL,
    `cover_sticker_id` INTEGER NULL,
    `sort` INTEGER NOT NULL DEFAULT 0,
    `archived_at` DATETIME(3) NULL,
    `created_by` VARCHAR(255) NOT NULL,
    `updated_by` VARCHAR(255) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `sticker_packs_hash_key`(`hash`),
    INDEX `sticker_packs_scope_org_id_archived_at_idx`(`scope`, `org_id`, `archived_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `stickers` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `hash` VARCHAR(32) NOT NULL,
    `pack_id` INTEGER NOT NULL,
    `file_path` VARCHAR(255) NOT NULL,
    `mime` VARCHAR(16) NOT NULL,
    `width` INTEGER NOT NULL,
    `height` INTEGER NOT NULL,
    `size_bytes` INTEGER NOT NULL,
    `sha256` CHAR(64) NOT NULL,
    `emoji` VARCHAR(16) NOT NULL,
    `keywords_km` VARCHAR(200) NULL,
    `keywords_en` VARCHAR(200) NULL,
    `sort` INTEGER NOT NULL DEFAULT 0,
    `archived_at` DATETIME(3) NULL,
    `blocked_at` DATETIME(3) NULL,
    `created_by` VARCHAR(255) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `stickers_hash_key`(`hash`),
    UNIQUE INDEX `stickers_pack_id_sha256_key`(`pack_id`, `sha256`),
    INDEX `stickers_pack_id_archived_at_idx`(`pack_id`, `archived_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `messages` ADD COLUMN `sticker_id` INTEGER NULL;

-- AddForeignKey
ALTER TABLE `stickers` ADD CONSTRAINT `stickers_pack_id_fkey` FOREIGN KEY (`pack_id`) REFERENCES `sticker_packs`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `messages` ADD CONSTRAINT `messages_sticker_id_fkey` FOREIGN KEY (`sticker_id`) REFERENCES `stickers`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
