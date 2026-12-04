import { ApiProperty } from '@nestjs/swagger';

/**
 * messages-tg-t3-stickers: what a client sees of a sticker. A sticker message points at its sticker; the image URL
 * is the viewer's own ticket route (chat checks the pack's rules on every open). A taken-down (blocked) sticker has
 * no URL: clients show its emoji instead. Pure (no Nest services), so messages.model can use it.
 */

/** The relation every message read includes, so a sticker message comes with its sticker. */
export const STICKER_INCLUDE = {
  include: { pack: { select: { hash: true } } },
} as const;

export type StickerRow = {
  hash: string;
  file_path: string;
  width: number;
  height: number;
  emoji: string;
  blocked_at: Date | null;
  archived_at?: Date | null;
  pack: { hash: string };
};

export class StickerDto {
  @ApiProperty({ description: 'The sticker id.' })
  hash!: string;

  @ApiProperty({ description: 'Its pack id.' })
  pack_hash!: string;

  @ApiProperty({ description: 'Image width in pixels (128-512).' })
  width!: number;

  @ApiProperty({ description: 'Image height in pixels (128-512).' })
  height!: number;

  @ApiProperty({ description: 'The emoji it stands for (its text fallback).' })
  emoji!: string;

  @ApiProperty({
    nullable: true,
    type: String,
    description:
      "The image (this viewer's ticket route); null when the sticker was taken down: show the emoji.",
  })
  url!: string | null;
}

export function stickerView(
  row: StickerRow | null | undefined,
  baseUrl: string,
): StickerDto | null {
  if (!row) return null;
  return {
    hash: row.hash,
    pack_hash: row.pack.hash,
    width: row.width,
    height: row.height,
    emoji: row.emoji,
    url: row.blocked_at ? null : `${baseUrl}${row.file_path}`,
  };
}
