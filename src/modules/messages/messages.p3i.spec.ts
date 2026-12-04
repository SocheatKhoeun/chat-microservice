/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MessagesService, SEARCH_SCAN_MAX } from './messages.service';
import { SearchMessagesQueryDto } from './messages.model';
import { MEDIA_KIND_WHERE, attachmentFileName } from './media-kinds';
import { MEDIA_KIND_WHERE as GALLERY_KINDS } from './media-gallery.service';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';

type Row = {
  id: number;
  message_conent: string | null;
  message_key: string | null;
  attachments?: { file_url: string; file_name?: string | null }[];
  link_preview?: { id: number } | null;
};

const row = (
  id: number,
  text: string | null,
  extra: Partial<Row> = {},
): Row => ({
  id,
  ...(text === null
    ? { message_conent: null, message_key: null }
    : encryptMessageContent(text)),
  ...extra,
});

function make(candidates: Row[]) {
  const scan = jest.fn(async (args: any) => {
    if (args.select) return candidates.slice(0, args.take);
    return args.where.id.in.map((id: number) => ({
      id,
      hash: `m${id}`,
      conversation_id: 7,
      sender_id: 'me',
      type: 'text',
      message_conent: null,
      message_key: null,
      topic_id: null,
      attachments: [],
      reactions: [],
      reads: [],
      deliveries: [],
      mentions: [],
      replied_message: null,
      deleted_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    }));
  });
  const svc = new MessagesService(
    {
      messages: { findMany: scan },
      conversation_members: {
        findMany: jest.fn(async () => [{ conversation_id: 7 }]),
      },
    } as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    {
      assertMembership: jest
        .fn()
        .mockResolvedValue({ id: 7, hash: 'c', type: 'group', members: [] }),
    } as never,
    { notifyUsers: jest.fn(), safeBroadcast: (f: () => void) => f() } as never,
    {} as never,
    { send: jest.fn() } as never,
  );
  return { svc, scan };
}

const q = (
  over: Partial<SearchMessagesQueryDto> = {},
): SearchMessagesQueryDto => ({ q: 'report', ...over });

beforeEach(() => chatRateLimiter.reset());

describe('P3i A13 search type filter', () => {
  it('no type ("All"): the text or any file name (a captionless file too), same scan bound, no preview read', async () => {
    const t = make([
      row(4, null, {
        attachments: [
          { file_url: 'chat/u1/x1.pdf', file_name: 'Q3 Report.pdf' },
        ],
      }),
      row(3, 'the report', { attachments: [] }),
      row(2, 'nothing', { attachments: [{ file_url: 'chat/u1/b.pdf' }] }),
      row(1, null, { attachments: [{ file_url: 'report/u1/c.png' }] }),
    ]);
    const r = await t.svc.searchInConversation('me', 'c', q());
    const args = t.scan.mock.calls[0][0];
    expect(args.where.message_conent).toBeUndefined();
    expect(args.where.AND[2]).toEqual({
      OR: [{ message_conent: { not: null } }, { attachments: { some: {} } }],
    });
    expect(args.select.attachments).toEqual({
      select: { file_url: true, file_name: true },
    });
    expect(args.take).toBe(SEARCH_SCAN_MAX);
    expect(args.select.link_preview).toBe(false);
    expect(r.data.map((m) => m.id)).toEqual([4, 3]);
  });

  it.each(['media', 'files', 'voice', 'audio'] as const)(
    '%s: only messages with that kind of attachment (the gallery map), captionless allowed',
    async (type) => {
      const t = make([]);
      await t.svc.searchInConversation('me', 'c', q({ type }));
      const args = t.scan.mock.calls[0][0];
      expect(args.where.AND[2]).toEqual({
        attachments: { some: MEDIA_KIND_WHERE[type] },
      });
      expect(args.select.attachments).toEqual({
        where: MEDIA_KIND_WHERE[type],
        select: { file_url: true, file_name: true },
      });
      expect(args.where.hides).toEqual({ none: { user_id: 'me' } });
    },
  );

  it('files: matches the caption or the file name (case-insensitive), not the folder path', async () => {
    const t = make([
      row(5, null, {
        attachments: [{ file_url: 'chat/u1/Monthly%20Report.pdf' }],
      }),
      row(4, 'see the REPORT', {
        attachments: [{ file_url: 'chat/u1/a.pdf' }],
      }),
      row(3, null, { attachments: [{ file_url: 'report/u1/b.pdf' }] }),
      row(2, 'other', { attachments: [{ file_url: 'chat/u1/c.pdf' }] }),
    ]);
    const r = await t.svc.searchInConversation('me', 'c', q({ type: 'files' }));
    expect(r.data.map((m) => m.id)).toEqual([5, 4]);
  });

  it('links: the text must match and hold a link or a stored preview', async () => {
    const t = make([
      row(4, 'report at https://example.com/x', { link_preview: null }),
      row(3, 'report only', { link_preview: null }),
      row(2, 'report (preview row)', { link_preview: { id: 9 } }),
      row(1, 'https://example.com/other', { link_preview: null }),
    ]);
    const r = await t.svc.searchInConversation('me', 'c', q({ type: 'links' }));
    const args = t.scan.mock.calls[0][0];
    expect(args.where.AND[2]).toEqual({ message_conent: { not: null } });
    expect(args.select.attachments).toBe(false);
    expect(args.select.link_preview).toEqual({ select: { id: true } });
    expect(r.data.map((m) => m.id)).toEqual([4, 2]);
  });

  it('the global search takes the same filter over my chats only', async () => {
    const t = make([
      row(2, 'voice report', { attachments: [{ file_url: 'v.ogg' }] }),
    ]);
    const r = await t.svc.searchAllConversations('me', q({ type: 'voice' }));
    const args = t.scan.mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ conversation_id: { in: [7] } });
    expect(args.where.AND[2]).toEqual({
      attachments: { some: MEDIA_KIND_WHERE.voice },
    });
    expect(r.data.map((m) => m.id)).toEqual([2]);
  });

  it('the gallery and the search share one kind map', () => {
    expect(GALLERY_KINDS).toBe(MEDIA_KIND_WHERE);
  });

  it('type is one of the five kinds, or absent', async () => {
    const errs = async (type: unknown) =>
      (
        await validate(
          plainToInstance(SearchMessagesQueryDto, { q: 'report', type }),
        )
      ).map((e) => e.property);
    for (const ok of ['media', 'files', 'voice', 'audio', 'links', undefined])
      expect(await errs(ok)).toEqual([]);
    expect(await errs('photos')).toEqual(['type']);
    expect(await errs('')).toEqual(['type']);
  });

  it('attachmentFileName: last segment, query cut, decoded, a bad escape kept as is', () => {
    expect(attachmentFileName('a/b/My%20File.pdf?x=1#y')).toBe('My File.pdf');
    expect(attachmentFileName('plain.txt')).toBe('plain.txt');
    expect(attachmentFileName('a/bad%E0%A4.pdf')).toBe('bad%E0%A4.pdf');
    expect(attachmentFileName('a/')).toBe('');
  });
});
