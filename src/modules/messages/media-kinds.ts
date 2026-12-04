import type { Prisma } from '../../../generated/prisma/client';
import type { MediaKind } from './messages.model';

/** P3f C15: which attachments each gallery tab shows (a voice note is an audio file with is_voice). P3i A13: the
 * search type filter uses the same map, so a search tab and the gallery tab always agree. */
export const MEDIA_KIND_WHERE: Record<
  Exclude<MediaKind, 'links'>,
  Prisma.message_attachmentsWhereInput
> = {
  media: { file_type: { in: ['image', 'video'] } },
  files: { file_type: 'file' },
  voice: { file_type: 'audio', is_voice: true },
  audio: { file_type: 'audio', is_voice: false },
};

/** An http(s) link in a message's text (the same rule the composer and P3e use: scheme first). */
export const LINK_RE = /\bhttps?:\/\/[^\s<>"']+/i;

/** P3i: the file name a member sees for an attachment: the last path segment of its URL, decoded (never throws). */
export function attachmentFileName(fileUrl: string): string {
  const last = fileUrl.split(/[?#]/)[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
