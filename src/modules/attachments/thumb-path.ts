/**
 * C4: a server-made thumbnail is stored next to its file: "<file path>.thumb.webp". Opening it is allowed exactly
 * when opening the file is (AttachmentsService.mayOpen checks the base path), so it needs no table of its own.
 */
export const THUMB_SUFFIX = '.thumb.webp';

export const thumbPathFor = (filePath: string): string =>
  filePath + THUMB_SUFFIX;

/** The file a thumbnail path belongs to, or null when the path is not a thumbnail. */
export const thumbBase = (path: string): string | null =>
  path.endsWith(THUMB_SUFFIX) && path.length > THUMB_SUFFIX.length
    ? path.slice(0, -THUMB_SUFFIX.length)
    : null;
