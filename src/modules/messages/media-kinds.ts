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

/** Control, zero-width and bidi-override characters: never part of a shown name (a right-to-left override can make
 * "cod.exe" look like "exe.doc"). */
const UNSAFE_NAME_CHARS =
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
export const FILE_NAME_MAX = 255;

/**
 * The display name kept for an upload: the client's hint without any folder part or unsafe character, at most 255
 * characters, and always ending in the stored file's real extension (a hint that claims another type gets it
 * appended), so the name never hides what the file is. Null when nothing usable is left.
 */
export function displayFileName(
  hint: string | null | undefined,
  storedUrl: string,
): string | null {
  if (typeof hint !== 'string') return null;
  const name = hint
    .normalize('NFC')
    .replace(UNSAFE_NAME_CHARS, '')
    .split(/[\\/]/)
    .pop()!
    .trim();
  if (!name || name === '.' || name === '..') return null;
  const ext = /\.([a-z0-9]{1,10})$/i.exec(storedUrl.split(/[?#]/)[0])?.[1];
  const real = ext ? `.${ext.toLowerCase()}` : '';
  const owns = !!real && name.toLowerCase().endsWith(real);
  // the extension the name ends with: its own spelling when right, else the real one appended
  const tail = owns ? name.slice(-real.length) : real;
  let stem = owns ? name.slice(0, -real.length) : name;
  const chars = [...stem];
  if (chars.length + tail.length > FILE_NAME_MAX)
    stem = chars
      .slice(0, FILE_NAME_MAX - tail.length)
      .join('')
      .trimEnd();
  return stem + tail;
}

/** P3i: the file name a member sees for an attachment: the last path segment of its URL, decoded (never throws). */
export function attachmentFileName(
  fileUrl: string,
  fileName?: string | null,
): string {
  if (fileName) return fileName;
  const last = fileUrl.split(/[?#]/)[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
