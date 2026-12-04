/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await */
import { HttpException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MEDIA_KIND_WHERE, MediaGalleryService } from './media-gallery.service';
import { MediaGalleryQueryDto } from './messages.model';
import {
  SEARCH_LIMIT_MAX,
  SEARCH_SCAN_MAX,
  notHiddenFor,
} from './messages.service';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import {
  RATE_DEFAULTS,
  chatRateLimiter,
} from '../../common/services/rate-limit/rate-limit';

const full = (id: number) => ({
  id,
  hash: `m${id}`,
  conversation_id: 7,
  sender_id: 'me',
  type: 'image',
  message_conent: null,
  message_key: null,
  topic_id: null,
  attachments: [{ id, file_url: `f/${id}.jpg`, file_type: 'image' }],
  reactions: [],
  reads: [],
  deliveries: [],
  mentions: [],
  replied_message: null,
  link_preview: null,
  deleted_at: null,
  created_at: new Date(),
  updated_at: new Date(),
});

/** Scan rows for the links tab, newest first: ids n..1. */
const scanRows = (
  n: number,
  text: (id: number) => string | null,
  preview: (id: number) => boolean = () => false,
) =>
  Array.from({ length: n }, (_, i) => {
    const id = n - i;
    const t = text(id);
    return {
      id,
      ...(t === null
        ? { message_conent: null, message_key: null }
        : encryptMessageContent(t)),
      link_preview: preview(id) ? { id } : null,
    };
  });

function make(
  opts: {
    page?: (args: any) => number[];
    scan?: ReturnType<typeof scanRows>;
    topic?: { id: number } | null;
    member?: boolean;
  } = {},
) {
  const findMany = jest.fn(async (args: any) => {
    if (args.select) {
      const lt = args.where.AND[1]?.id?.lt ?? Infinity;
      return (opts.scan ?? []).filter((r) => r.id < lt).slice(0, args.take);
    }
    if (args.where.id?.in) return args.where.id.in.map(full);
    return (opts.page ? opts.page(args) : []).map(full);
  });
  const count = jest.fn(async (args: any) =>
    args.where.file_type === 'file'
      ? 4
      : args.where.is_voice
        ? 2
        : args.where.file_type === 'audio'
          ? 1
          : 9,
  );
  const topicFind = jest.fn(async () =>
    opts.topic === undefined ? { id: 5 } : opts.topic,
  );
  const assertMembership = jest.fn(async () => {
    if (opts.member === false)
      throw new NotFoundException('Conversation not found!');
    return { id: 7, hash: 'c', type: 'group', members: [] };
  });
  const svc = new MediaGalleryService(
    {
      messages: { findMany },
      message_attachments: { count },
      conversation_topics: { findFirst: topicFind },
    } as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    { assertMembership } as never,
  );
  return { svc, findMany, count, topicFind, assertMembership };
}

const q = (over: Partial<MediaGalleryQueryDto> = {}): MediaGalleryQueryDto => ({
  type: 'media',
  ...over,
});

const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw new Error('not an HttpException');
  return e.getStatus();
};

const ids = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => from - i);

beforeEach(() => chatRateLimiter.reset());

describe('P3f C15 shared media: who and what', () => {
  it('checks membership first; a non-member gets 404 and nothing is read', async () => {
    const t = make({ member: false });
    expect(await status(t.svc.list('x', 'c', q()))).toBe(404);
    expect(await status(t.svc.counts('x', 'c'))).toBe(404);
    expect(t.findMany).not.toHaveBeenCalled();
    expect(t.count).not.toHaveBeenCalled();
    expect(t.assertMembership).toHaveBeenCalledWith('c', 'x');
  });

  it('scope: this conversation, not deleted, not hidden for me, not in a deleted topic', async () => {
    const t = make();
    await t.svc.list('me', 'c', q());
    const where = t.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toMatchObject({
      conversation_id: 7,
      deleted_at: null,
      ...notHiddenFor('me'),
      OR: [{ topic_id: null }, { topic: { status: 1 } }],
    });
    expect(t.findMany.mock.calls[0][0].orderBy).toEqual({ id: 'desc' });
  });

  it.each([
    ['media', { file_type: { in: ['image', 'video'] } }],
    ['files', { file_type: 'file' }],
    ['voice', { file_type: 'audio', is_voice: true }],
    ['audio', { file_type: 'audio', is_voice: false }],
  ] as const)(
    '%s picks messages with an attachment of that kind',
    async (type, kind) => {
      const t = make();
      await t.svc.list('me', 'c', q({ type }));
      expect(MEDIA_KIND_WHERE[type]).toEqual(kind);
      expect(t.findMany.mock.calls[0][0].where.attachments).toEqual({
        some: kind,
      });
    },
  );

  it('pages newest first: default 30, next_cursor = last id of a full page, null on a short one', async () => {
    const t = make({ page: (a) => ids(a.take, 100) });
    const r = await t.svc.list('me', 'c', q());
    expect(t.findMany.mock.calls[0][0].take).toBe(30);
    expect(r.data.map((m) => m.id)).toEqual(ids(30, 100));
    expect(r.next_cursor).toBe(71);

    const s = make({ page: () => [5, 3] });
    const r2 = await s.svc.list('me', 'c', q({ cursor: 71, limit: 10 }));
    expect(s.findMany.mock.calls[0][0].where.AND[1]).toEqual({
      id: { lt: 71 },
    });
    expect(r2.next_cursor).toBeNull();
  });

  it('a page never asks for more than 100 rows', async () => {
    const t = make();
    await t.svc.list('me', 'c', q({ limit: 5000 }));
    expect(t.findMany.mock.calls[0][0].take).toBe(100);
  });

  it('topic_hash: "general" = outside any topic; a live topic = that topic; an unknown one = 404', async () => {
    const g = make();
    await g.svc.list('me', 'c', q({ topic_hash: 'general' }));
    expect(g.findMany.mock.calls[0][0].where.AND[0].topic_id).toBeNull();
    expect(g.topicFind).not.toHaveBeenCalled();

    const t = make({ topic: { id: 5 } });
    await t.svc.list('me', 'c', q({ topic_hash: 'tp' }));
    expect(t.topicFind.mock.calls[0]).toEqual([
      {
        where: { hash: 'tp', conversation_id: 7, status: 1 },
        select: { id: true },
      },
    ]);
    expect(t.findMany.mock.calls[0][0].where.AND[0].topic_id).toBe(5);

    const u = make({ topic: null });
    expect(await status(u.svc.list('me', 'c', q({ topic_hash: 'zz' })))).toBe(
      404,
    );
    expect(u.findMany).not.toHaveBeenCalled();
  });

  it('answers MessageResponseDto rows with their attachments', async () => {
    const t = make({ page: () => [9] });
    const r = await t.svc.list('me', 'c', q());
    expect(r.data[0].hash).toBe('m9');
    expect(r.data[0].attachments?.length).toBe(1);
  });
});

describe('P3f C15 shared media: links', () => {
  it('finds http(s) links in the decrypted text or a stored preview; plain text and other schemes are skipped', async () => {
    const t = make({
      scan: scanRows(
        8,
        (id) =>
          ({
            8: 'see https://example.com/a',
            7: 'no link here',
            6: 'ftp://files.example.com',
            5: 'HTTP://EXAMPLE.ORG',
            4: null,
            3: 'javascript:alert(1)',
            2: 'mail me at a@b.c',
            1: 'http://x.io',
          })[id] ?? null,
        (id) => id === 4,
      ),
    });
    const r = await t.svc.list('me', 'c', q({ type: 'links' }));
    expect(r.data.map((m) => m.id)).toEqual([8, 5, 4, 1]);
    expect(r.next_cursor).toBeNull();
    const scan = t.findMany.mock.calls[0][0];
    expect(scan.take).toBe(SEARCH_SCAN_MAX);
    expect(scan.where.AND[0]).toMatchObject({
      deleted_at: null,
      ...notHiddenFor('me'),
    });
    expect(scan.select).toEqual({
      id: true,
      message_conent: true,
      message_key: true,
      link_preview: { select: { id: true } },
    });
  });

  it('stops at `limit` (max 50) and pages on from the last match', async () => {
    const t = make({ scan: scanRows(300, (id) => `https://e.com/${id}`) });
    const r = await t.svc.list('me', 'c', q({ type: 'links', limit: 100 }));
    expect(r.data.length).toBe(SEARCH_LIMIT_MAX);
    expect(r.next_cursor).toBe(300 - SEARCH_LIMIT_MAX + 1);
    const d = make({ scan: scanRows(300, (id) => `https://e.com/${id}`) });
    expect(
      (await d.svc.list('me', 'c', q({ type: 'links' }))).data.length,
    ).toBe(20);
  });

  it('decrypts at most SEARCH_SCAN_MAX rows per call; a cut page points past the scanned rows', async () => {
    const t = make({
      scan: scanRows(3000, (id) => (id <= 2 ? 'https://e.com' : 'text')),
    });
    const first = await t.svc.list('me', 'c', q({ type: 'links' }));
    expect(first.data).toEqual([]);
    expect(first.next_cursor).toBe(3000 - SEARCH_SCAN_MAX + 1);
    const second = await t.svc.list(
      'me',
      'c',
      q({ type: 'links', cursor: first.next_cursor! }),
    );
    expect(second.data.map((m) => m.id)).toEqual([2, 1]);
    expect(second.next_cursor).toBeNull();
  });

  it('links spends its own gallery budget (each call decrypts), never the search one; other tabs spend none', async () => {
    const t = make();
    for (let i = 0; i < RATE_DEFAULTS.gallery.limit + 5; i++)
      await t.svc.list('me', 'c', q({ type: 'media' }));
    for (let i = 0; i < RATE_DEFAULTS.search.limit; i++)
      chatRateLimiter.assert('search', 'me');
    for (let i = 0; i < RATE_DEFAULTS.gallery.limit; i++)
      await t.svc.list('me', 'c', q({ type: 'links' }));
    expect(await status(t.svc.list('me', 'c', q({ type: 'links' })))).toBe(429);
    // another user is not affected
    await t.svc.list('other', 'c', q({ type: 'links' }));
  });
});

describe('P3f C15 shared media: counts', () => {
  it('counts attachments of each kind inside the same visible scope', async () => {
    const t = make();
    expect(await t.svc.counts('me', 'c')).toEqual({
      media: 9,
      files: 4,
      voice: 2,
      audio: 1,
    });
    expect(t.count).toHaveBeenCalledTimes(4);
    for (const [args] of t.count.mock.calls as any[])
      expect(args.where.message).toMatchObject({
        conversation_id: 7,
        deleted_at: null,
        ...notHiddenFor('me'),
      });
  });

  it('a topic narrows the counts; an unknown topic is 404', async () => {
    const t = make({ topic: { id: 5 } });
    await t.svc.counts('me', 'c', 'tp');
    expect((t.count.mock.calls[0] as any)[0].where.message.topic_id).toBe(5);
    const u = make({ topic: null });
    expect(await status(u.svc.counts('me', 'c', 'zz'))).toBe(404);
  });
});

describe('P3f C15 query rules', () => {
  const check = async (raw: Record<string, unknown>) =>
    (await validate(plainToInstance(MediaGalleryQueryDto, raw))).map(
      (e) => e.property,
    );

  it('type is one of the five tabs', async () => {
    expect(await check({ type: 'media' })).toEqual([]);
    expect(await check({ type: 'links', cursor: '9', limit: '50' })).toEqual(
      [],
    );
    expect(await check({})).toEqual(['type']);
    expect(await check({ type: 'gifs' })).toEqual(['type']);
    expect(await check({ type: ['media', 'files'] })).toEqual(['type']);
  });

  it('cursor >= 1, limit 1-100, topic_hash <= 64 characters', async () => {
    expect(await check({ type: 'media', cursor: '0' })).toEqual(['cursor']);
    expect(await check({ type: 'media', cursor: 'abc' })).toEqual(['cursor']);
    expect(await check({ type: 'media', limit: '101' })).toEqual(['limit']);
    expect(await check({ type: 'media', limit: '0' })).toEqual(['limit']);
    expect(await check({ type: 'media', topic_hash: 'x'.repeat(65) })).toEqual([
      'topic_hash',
    ]);
    expect(await check({ type: 'media', topic_hash: '' })).toEqual([
      'topic_hash',
    ]);
  });
});
