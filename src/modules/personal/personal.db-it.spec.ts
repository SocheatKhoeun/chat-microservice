/**
 * P2 Saved/Drafts/media metadata against a real chat database (the migrated schema): FKs, unique keys, cascades,
 * VARBINARY waveform, encryption at rest. Runs only with CHAT_DB_IT=1 and a DATABASE_URL on 127.0.0.1 (local dev
 * DB); every row it makes is synthetic ("p2it-" ids) and is removed afterwards.
 */
import { HttpException } from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { ConversationsService } from '../conversations/conversations.service';
import { MessageResponseDto } from '../messages/messages.model';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { PersonalService } from './personal.service';

const run =
  process.env.CHAT_DB_IT === '1' &&
  /@127\.0\.0\.1:/.test(process.env.DATABASE_URL ?? '');
const d = run ? describe : describe.skip;

const TAG = `p2it-${process.pid}`;
const A = `${TAG}-a`;
const B = `${TAG}-b`;
const C = `${TAG}-c`;

d('P2 Saved / Drafts / media metadata on the real schema', () => {
  let prisma: PrismaService;
  let svc: PersonalService;
  const events = {
    notifyUser: jest.fn(),
    safeBroadcast: (f: () => void) => f(),
  };
  let conv: { id: number; hash: string };
  let topic: { id: number; hash: string };
  let m1: { id: number; hash: string | null };
  let m2: { id: number; hash: string | null };

  const status = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(HttpException);
    return (e as HttpException).getStatus();
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const conversations = new ConversationsService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
    );
    svc = new PersonalService(
      prisma,
      { getFileBaseUrl: async () => 'http://s3/' } as never,
      conversations,
      events as never,
    );
    await prisma.users.createMany({ data: [{ id: A }, { id: B }, { id: C }] });
    conv = await prisma.conversations.create({
      data: {
        hash: `${TAG}-conv`,
        type: 'group',
        name: 'P2 IT',
        created_by: A,
        members: {
          create: [
            { user_id: A, role: 'owner' },
            { user_id: B, role: 'member' },
          ],
        },
      },
    });
    topic = await prisma.conversation_topics.create({
      data: {
        hash: `${TAG}-t`,
        conversation_id: conv.id,
        name: 'T',
        created_by: A,
      },
    });
    const msg = (hash: string, text: string) =>
      prisma.messages.create({
        data: {
          hash,
          conversation_id: conv.id,
          sender_id: A,
          type: 'text',
          ...encryptMessageContent(text),
        },
      });
    m1 = await msg(`${TAG}-m1`, 'first message');
    m2 = await msg(`${TAG}-m2`, 'second message');
  });

  beforeEach(() => {
    chatRateLimiter.reset();
    events.notifyUser.mockClear();
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.conversations.deleteMany({
      where: { hash: { startsWith: TAG } },
    });
    await prisma.users.deleteMany({ where: { id: { startsWith: TAG } } });
    await prisma.$disconnect();
  });

  it('save: member only, twice is fine, list is per user and newest first, unsave removes', async () => {
    expect(await svc.save(A, conv.hash, m1.hash!)).toEqual({
      saved: true,
      message_hash: m1.hash!,
    });
    await svc.save(A, conv.hash, m1.hash!);
    await svc.save(A, conv.hash, m2.hash!);
    expect(await prisma.message_saves.count({ where: { user_id: A } })).toBe(2);
    expect(await status(svc.save(C, conv.hash, m1.hash!))).toBe(403);
    expect(await status(svc.save(A, conv.hash, 'nope'))).toBe(404);

    const list = await svc.listSaved(A, {});
    expect(list.data.map((s) => s.message.hash)).toEqual([m2.hash!, m1.hash!]);
    expect(list.data[0]).toMatchObject({ conversation_hash: conv.hash });
    expect(list.data[0].message.content).toBe('second message');
    expect((await svc.listSaved(B, {})).data).toEqual([]);

    const page = await svc.listSaved(A, { limit: 1 });
    expect(page.data).toHaveLength(1);
    const next = await svc.listSaved(A, {
      limit: 1,
      cursor: page.next_cursor!,
    });
    expect(next.data[0].message.hash).toBe(m1.hash!);

    await svc.unsave(A, m2.hash!);
    expect(
      (await svc.listSaved(A, {})).data.map((s) => s.message.hash),
    ).toEqual([m1.hash!]);
  });

  it('the saved list hides deleted messages and conversations the user left; a hard delete cascades', async () => {
    await svc.save(B, conv.hash, m1.hash!);
    await prisma.conversation_members.updateMany({
      where: { conversation_id: conv.id, user_id: B },
      data: { left_at: new Date() },
    });
    expect((await svc.listSaved(B, {})).data).toEqual([]);
    await prisma.conversation_members.updateMany({
      where: { conversation_id: conv.id, user_id: B },
      data: { left_at: null },
    });
    expect((await svc.listSaved(B, {})).data).toHaveLength(1);

    const tmp = await prisma.messages.create({
      data: {
        hash: `${TAG}-m3`,
        conversation_id: conv.id,
        sender_id: A,
        type: 'text',
        ...encryptMessageContent('x'),
      },
    });
    await svc.save(B, conv.hash, tmp.hash!);
    await prisma.messages.update({
      where: { id: tmp.id },
      data: { deleted_at: new Date() },
    });
    expect(
      (await svc.listSaved(B, {})).data.map((s) => s.message.hash),
    ).toEqual([m1.hash!]);
    await prisma.messages.delete({ where: { id: tmp.id } });
    expect(
      await prisma.message_saves.count({ where: { message_id: tmp.id } }),
    ).toBe(0);
  });

  it('drafts: encrypted at rest, one per conversation and topic, preview capped, synced, blank deletes', async () => {
    const long = 'ក'.repeat(150);
    const d1 = await svc.putDraft(A, conv.hash, {
      text: long,
      reply_to_message_hash: m1.hash!,
    });
    expect(d1).toMatchObject({
      conversation_hash: conv.hash,
      topic_hash: null,
      text: long,
      reply_to_message_hash: m1.hash!,
    });
    await svc.putDraft(A, conv.hash, {
      text: 'topic draft',
      topic_hash: topic.hash,
    });
    await svc.putDraft(A, conv.hash, {
      text: 'general again',
      topic_hash: 'general',
    }); // same row as no topic

    const rows = await prisma.conversation_drafts.findMany({
      where: { user_id: A },
    });
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.draft_content).not.toContain('general again');
      expect(r.draft_content).not.toContain('topic draft');
    }

    expect(await svc.getDraft(A, conv.hash)).toMatchObject({
      text: 'general again',
      reply_to_message_hash: null,
    });
    expect(await svc.getDraft(A, conv.hash, topic.hash)).toMatchObject({
      text: 'topic draft',
      topic_hash: topic.hash,
    });
    expect(await svc.getDraft(B, conv.hash)).toBeNull();

    await svc.putDraft(A, conv.hash, { text: long });
    const list = await svc.listDrafts(A);
    expect(list.data).toHaveLength(2);
    const general = list.data.find((x) => x.topic_hash === null)!;
    expect(Array.from(general.preview)).toHaveLength(100);
    expect(list.data.find((x) => x.topic_hash === topic.hash)!.preview).toBe(
      'topic draft',
    );

    expect(events.notifyUser).toHaveBeenCalledWith(
      A,
      'draft:updated',
      expect.objectContaining({ conversation_hash: conv.hash, deleted: false }),
    );
    expect(await svc.putDraft(A, conv.hash, { text: '   ' })).toBeNull();
    expect(events.notifyUser).toHaveBeenLastCalledWith(
      A,
      'draft:updated',
      expect.objectContaining({ deleted: true, preview: null }),
    );
    await svc.deleteDraft(A, conv.hash, topic.hash);
    expect((await svc.listDrafts(A)).data).toEqual([]);

    expect(await status(svc.putDraft(C, conv.hash, { text: 'x' }))).toBe(403);
    expect(
      await status(
        svc.putDraft(A, conv.hash, { text: 'x', topic_hash: 'nope' }),
      ),
    ).toBe(404);
    expect(
      await status(
        svc.putDraft(A, conv.hash, {
          text: 'x',
          reply_to_message_hash: 'nope',
        }),
      ),
    ).toBe(404);
  });

  it("a deleted topic's draft and a left conversation's draft are not listed", async () => {
    await svc.putDraft(B, conv.hash, {
      text: 'in topic',
      topic_hash: topic.hash,
    });
    await prisma.conversation_topics.update({
      where: { id: topic.id },
      data: { status: 0 },
    });
    expect((await svc.listDrafts(B)).data).toEqual([]);
    await prisma.conversation_topics.update({
      where: { id: topic.id },
      data: { status: 1 },
    });
    await prisma.conversation_members.updateMany({
      where: { conversation_id: conv.id, user_id: B },
      data: { left_at: new Date() },
    });
    expect((await svc.listDrafts(B)).data).toEqual([]);
    await prisma.conversation_members.updateMany({
      where: { conversation_id: conv.id, user_id: B },
      data: { left_at: null },
    });
  });

  it('media metadata: the waveform (VARBINARY 64) and voice flag round-trip to the response', async () => {
    const wave = Uint8Array.from({ length: 64 }, (_, i) => i * 4);
    const m = await prisma.messages.create({
      data: {
        hash: `${TAG}-v`,
        conversation_id: conv.id,
        sender_id: A,
        type: 'audio',
        attachments: {
          create: [
            {
              file_url: `${TAG}/v.ogg`,
              file_type: 'audio',
              is_voice: true,
              size: 12345,
              duration_ms: 4200,
              waveform: wave,
            },
          ],
        },
      },
      include: { attachments: true },
    });
    const dto = new MessageResponseDto(m as never, 'http://s3/');
    expect(dto.attachments[0]).toMatchObject({
      is_voice: true,
      size: 12345,
      duration_ms: 4200,
      width: null,
      waveform: Buffer.from(wave).toString('base64'),
      thumb_url: null,
    });
    await expect(
      prisma.message_attachments.create({
        data: {
          message_id: m.id,
          file_url: `${TAG}/w.ogg`,
          file_type: 'audio',
          waveform: new Uint8Array(65),
        },
      }),
    ).rejects.toThrow();
  });
});
