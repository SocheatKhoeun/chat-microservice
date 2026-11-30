/**
 * Pb1 mentions (CEO Yes 2026-11-30). A message mentions people with `mentions: [{user_id, offset, length}]` beside its
 * plain text: offset/length are UTF-16 code units (the same in JS and Dart), and the range is the "@Name" the sender
 * typed, so an app without mention support still shows readable text. Only ids and ranges are stored, never a name.
 *
 * The server decides, at send and at edit time:
 *  - mentions exist in groups only;
 *  - each user is an active member of that group and not the sender;
 *  - each range lies inside the text and starts with "@"; ranges do not overlap; at most MAX_MENTIONS per message.
 */
export const MAX_MENTIONS = 20;
export const MAX_MENTION_LENGTH = 256;

export interface MentionInput {
  user_id: string;
  offset: number;
  length: number;
}

export type MentionErrorCode =
  | 'MENTION_NOT_GROUP'
  | 'MENTION_TOO_MANY'
  | 'MENTION_OUT_OF_RANGE'
  | 'MENTION_OVERLAP'
  | 'MENTION_SELF'
  | 'MENTION_NOT_MEMBER';

export type MentionCheck =
  | { ok: true; mentions: MentionInput[] }
  | { ok: false; code: MentionErrorCode };

export const MENTION_MESSAGES: Record<MentionErrorCode, string> = {
  MENTION_NOT_GROUP:
    'Mentions are only for group chats!||ការលើកឈ្មោះប្រើបានតែក្នុងក្រុមប៉ុណ្ណោះ!',
  MENTION_TOO_MANY: `A message can mention at most ${MAX_MENTIONS} people!||សារមួយអាចលើកឈ្មោះបានយ៉ាងច្រើន ${MAX_MENTIONS} នាក់!`,
  MENTION_OUT_OF_RANGE:
    'A mention must point at an "@name" inside the message text!||ការលើកឈ្មោះត្រូវតែចង្អុលទៅ "@ឈ្មោះ" ក្នុងអត្ថបទសារ!',
  MENTION_OVERLAP:
    'Two mentions cannot overlap!||ការលើកឈ្មោះពីរមិនអាចជាន់គ្នាបានទេ!',
  MENTION_SELF:
    'You cannot mention yourself!||អ្នកមិនអាចលើកឈ្មោះខ្លួនឯងបានទេ!',
  MENTION_NOT_MEMBER:
    'You can only mention members of this group!||អ្នកអាចលើកឈ្មោះបានតែសមាជិកក្រុមនេះប៉ុណ្ណោះ!',
};

const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function checkMentions(
  input: readonly MentionInput[] | null | undefined,
  ctx: {
    content: string | null | undefined;
    senderId: string;
    memberIds: ReadonlySet<string>;
    isGroup: boolean;
  },
): MentionCheck {
  if (!input || input.length === 0) return { ok: true, mentions: [] };
  if (!ctx.isGroup) return { ok: false, code: 'MENTION_NOT_GROUP' };
  if (input.length > MAX_MENTIONS) return { ok: false, code: 'MENTION_TOO_MANY' };
  const text = ctx.content ?? '';
  const sorted = [...input].sort((a, b) => a.offset - b.offset);
  let end = 0;
  for (const m of sorted) {
    if (
      !isCount(m?.offset) ||
      !isCount(m?.length) ||
      m.length < 2 ||
      m.length > MAX_MENTION_LENGTH ||
      m.offset + m.length > text.length ||
      text[m.offset] !== '@'
    )
      return { ok: false, code: 'MENTION_OUT_OF_RANGE' };
    if (m.offset < end) return { ok: false, code: 'MENTION_OVERLAP' };
    end = m.offset + m.length;
  }
  for (const m of sorted) {
    if (m.user_id === ctx.senderId) return { ok: false, code: 'MENTION_SELF' };
    if (!ctx.memberIds.has(m.user_id))
      return { ok: false, code: 'MENTION_NOT_MEMBER' };
  }
  return {
    ok: true,
    mentions: sorted.map((m) => ({
      user_id: m.user_id,
      offset: m.offset,
      length: m.length,
    })),
  };
}

/**
 * After an edit by an app that sends no mentions: keep the stored ones whose range still points at an "@" inside the
 * new text (the rest are dropped, never moved).
 */
export function keptMentions(
  stored: readonly MentionInput[],
  content: string,
): MentionInput[] {
  let end = 0;
  const out: MentionInput[] = [];
  for (const m of [...stored].sort((a, b) => a.offset - b.offset)) {
    if (
      m.offset >= end &&
      m.offset + m.length <= content.length &&
      content[m.offset] === '@'
    ) {
      out.push(m);
      end = m.offset + m.length;
    }
  }
  return out;
}

/** The distinct users of a mention list, in first-seen order. */
export const mentionedUsers = (ms: readonly MentionInput[]): string[] => [
  ...new Set(ms.map((m) => m.user_id)),
];
