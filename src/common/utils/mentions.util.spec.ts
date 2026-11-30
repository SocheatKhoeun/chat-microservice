import {
  MAX_MENTIONS,
  MENTION_MESSAGES,
  checkMentions,
  keptMentions,
  mentionedUsers,
} from './mentions.util';

const ctx = (over: Partial<Parameters<typeof checkMentions>[1]> = {}) => ({
  content: 'hi @Sok and @Dara',
  senderId: 'me',
  memberIds: new Set(['me', 'sok', 'dara']),
  isGroup: true,
  ...over,
});
const sok = { user_id: 'sok', offset: 3, length: 4 };
const dara = { user_id: 'dara', offset: 12, length: 5 };

describe('Pb1 checkMentions', () => {
  it('no mentions is fine anywhere, even in a direct chat', () => {
    expect(checkMentions(undefined, ctx({ isGroup: false }))).toEqual({
      ok: true,
      mentions: [],
    });
    expect(checkMentions([], ctx({ isGroup: false }))).toEqual({
      ok: true,
      mentions: [],
    });
  });

  it('valid ranges come back sorted by offset, with only the 3 fields', () => {
    const r = checkMentions([{ ...dara, extra: 'x' } as any, sok], ctx());
    expect(r).toEqual({ ok: true, mentions: [sok, dara] });
  });

  it('refuses each rule with its code', () => {
    const code = (input: any[], c = ctx()) => {
      const r = checkMentions(input, c);
      return r.ok ? 'ok' : r.code;
    };
    expect(code([sok], ctx({ isGroup: false }))).toBe('MENTION_NOT_GROUP');
    expect(code(Array.from({ length: MAX_MENTIONS + 1 }, () => sok))).toBe(
      'MENTION_TOO_MANY',
    );
    expect(code([{ ...sok, offset: 2 }])).toBe('MENTION_OUT_OF_RANGE'); // not at "@"
    expect(code([{ ...sok, length: 1 }])).toBe('MENTION_OUT_OF_RANGE');
    expect(
      code([{ ...sok, length: 257 }], ctx({ content: '@' + 'x'.repeat(300) })),
    ).toBe('MENTION_OUT_OF_RANGE');
    expect(code([{ ...dara, length: 6 }])).toBe('MENTION_OUT_OF_RANGE'); // past the end
    expect(code([{ ...sok, offset: -1 }])).toBe('MENTION_OUT_OF_RANGE');
    expect(code([{ ...sok, offset: 3.5 }])).toBe('MENTION_OUT_OF_RANGE');
    expect(code([{ ...sok, offset: '3' }])).toBe('MENTION_OUT_OF_RANGE');
    expect(code([sok], ctx({ content: null }))).toBe('MENTION_OUT_OF_RANGE');
    expect(code([sok, { user_id: 'dara', offset: 3, length: 2 }])).toBe(
      'MENTION_OVERLAP',
    );
    expect(code([{ ...sok, user_id: 'me' }])).toBe('MENTION_SELF');
    expect(code([{ ...sok, user_id: 'stranger' }])).toBe('MENTION_NOT_MEMBER');
  });

  it('offsets are UTF-16 code units (Khmer and emoji count as JS counts them)', () => {
    const content = 'សួស្តី 👋 @សុខ';
    const offset = content.indexOf('@');
    expect(
      checkMentions(
        [{ user_id: 'sok', offset, length: content.length - offset }],
        ctx({ content }),
      ).ok,
    ).toBe(true);
  });

  it('every code has an en||km message', () => {
    for (const m of Object.values(MENTION_MESSAGES))
      expect(m).toMatch(/^[^|]+\|\|[^|]+$/);
  });
});

describe('Pb1 keptMentions / mentionedUsers', () => {
  it('an edit without mentions keeps only the ranges still at an "@", never moves them', () => {
    expect(keptMentions([dara, sok], 'hi @Sok and @Dara!')).toEqual([
      sok,
      dara,
    ]);
    expect(keptMentions([sok, dara], 'hi @Sok')).toEqual([sok]); // dara past the end
    expect(keptMentions([sok, dara], 'hello Sok and @Dara')).toEqual([]); // both shifted off "@"
  });

  it('distinct users in first-seen order', () => {
    expect(mentionedUsers([sok, dara, { ...sok, offset: 20 }])).toEqual([
      'sok',
      'dara',
    ]);
  });
});
