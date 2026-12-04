/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import {
  DisappearingService,
  FILE_RETRY_MS,
  ORG_OFF_ROUND,
  SWEEP_BATCH,
  sweepPollMs,
} from './disappearing.service';

/** T4 disappearing messages: the trusted timer routes, org off, and the expiry job (erase, files, retry). */
const CLIENT = 3;
const NOW = new Date('2026-12-06T00:00:00Z');

afterEach(() => delete process.env.CHAT_DISAPPEARING);
const on = () => (process.env.CHAT_DISAPPEARING = 'on');

const fail = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw new Error('not an HttpException');
  return { status: e.getStatus(), body: e.getResponse() as any };
};

const events = () => ({
  broadcastToConversation: jest.fn(),
  notifyUser: jest.fn(),
  safeBroadcast: (fn: () => void) => fn(),
});

function timerSvc(type = 'direct', members = ['me', 'peer']) {
  const update = jest.fn(async ({ data }: any) => ({
    hash: 'c1',
    disappear_after_s: data.disappear_after_s,
    disappear_set_by: data.disappear_set_by,
    disappear_set_at: data.disappear_set_at,
  }));
  const prisma = {
    users: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'foreign'
          ? { oauth_client_id: 99 }
          : { oauth_client_id: CLIENT },
      ),
    },
    conversations: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.hash === 'c1'
          ? {
              id: 1,
              hash: 'c1',
              type,
              members: members.map((user_id) => ({ user_id, left_at: null })),
            }
          : null,
      ),
      update,
    },
  };
  const ev = events();
  return {
    svc: new DisappearingService(prisma as never, ev as never),
    update,
    ev,
  };
}

describe('T4 PUT v1/server/conversations/:hash/disappearing', () => {
  it('flag off (default): 404, nothing written', async () => {
    const t = timerSvc();
    expect((await fail(t.svc.setTimer(CLIENT, 'c1', 'me', 86400))).status).toBe(
      404,
    );
    expect(t.update).not.toHaveBeenCalled();
  });

  it('a user of another client: 404; an unknown chat: 404; not a member: 403', async () => {
    on();
    const t = timerSvc();
    expect(
      (await fail(t.svc.setTimer(CLIENT, 'c1', 'foreign', 86400))).status,
    ).toBe(404);
    expect(
      (await fail(t.svc.setTimer(CLIENT, 'nope', 'me', 86400))).status,
    ).toBe(404);
    expect(
      (await fail(t.svc.setTimer(CLIENT, 'c1', 'stranger', 86400))).status,
    ).toBe(403);
    expect(t.update).not.toHaveBeenCalled();
  });

  it('a group: 400 DISAPPEARING_DIRECT_ONLY', async () => {
    on();
    const t = timerSvc('group');
    const e = await fail(t.svc.setTimer(CLIENT, 'c1', 'me', 86400));
    expect(e.status).toBe(400);
    expect(e.body.code).toBe('DISAPPEARING_DIRECT_ONLY');
  });

  it('a value outside 1d/1w/1m (e.g. 1 hour): 400 DISAPPEARING_VALUE', async () => {
    on();
    const t = timerSvc();
    const e = await fail(t.svc.setTimer(CLIENT, 'c1', 'me', 3600));
    expect(e.body.code).toBe('DISAPPEARING_VALUE');
  });

  it('set: stored with who and when (audit), members told by conversation:disappearing_changed; null turns it off', async () => {
    on();
    const t = timerSvc();
    const v = await t.svc.setTimer(CLIENT, 'c1', 'me', 604800, NOW);
    expect(t.update.mock.calls[0][0].data).toEqual({
      disappear_after_s: 604800,
      disappear_set_by: 'me',
      disappear_set_at: NOW,
    });
    expect(v).toEqual({
      conversation_hash: 'c1',
      disappear_after_s: 604800,
      disappear_set_by: 'me',
      disappear_set_at: NOW,
    });
    expect(t.ev.broadcastToConversation).toHaveBeenCalledWith(
      'c1',
      ['me', 'peer'],
      'conversation:disappearing_changed',
      v,
    );
    const off = await t.svc.setTimer(CLIENT, 'c1', 'peer', null, NOW);
    expect(off.disappear_after_s).toBeNull();
  });
});

describe('T4 POST v1/server/disappearing/off (org switch turned off)', () => {
  function offSvc(chatCount: number) {
    // a little store: direct chats with a timer; updateMany clears them
    const chats = Array.from({ length: chatCount }, (_, i) => ({
      id: i + 1,
      hash: `c${i + 1}`,
      on: true,
    }));
    const prisma = {
      users: {
        findMany: jest.fn(async ({ where }: any) =>
          where.id.in
            .filter((id: string) => id !== 'foreign')
            .map((id: string) => ({ id })),
        ),
      },
      conversations: {
        findMany: jest.fn(async ({ take }: any) =>
          chats
            .filter((c) => c.on)
            .slice(0, take)
            .map((c) => ({
              id: c.id,
              hash: c.hash,
              members: [{ user_id: 'u1', left_at: null }],
            })),
        ),
        updateMany: jest.fn(async ({ where }: any) => {
          let count = 0;
          for (const c of chats)
            if (where.id.in.includes(c.id) && c.on) {
              c.on = false;
              count++;
            }
          return { count };
        }),
      },
    };
    const ev = events();
    return {
      svc: new DisappearingService(prisma as never, ev as never),
      prisma,
      ev,
    };
  }

  it('flag off: 404', async () => {
    expect((await fail(offSvc(1).svc.orgOff(CLIENT, ['u1']))).status).toBe(404);
  });

  it('clears every timed direct chat of these users in rounds of 500, and a resend clears 0 (idempotent, resumable)', async () => {
    on();
    const t = offSvc(ORG_OFF_ROUND + 7);
    expect(await t.svc.orgOff(CLIENT, ['u1', 'u1'], NOW)).toEqual({
      cleared: ORG_OFF_ROUND + 7,
    });
    expect(t.prisma.conversations.findMany).toHaveBeenCalledTimes(2);
    expect(t.ev.broadcastToConversation).toHaveBeenCalledTimes(
      ORG_OFF_ROUND + 7,
    );
    expect(await t.svc.orgOff(CLIENT, ['u1'], NOW)).toEqual({ cleared: 0 });
  });

  it("only this client's users count: a foreign id alone clears nothing", async () => {
    on();
    const t = offSvc(3);
    expect(await t.svc.orgOff(CLIENT, ['foreign'])).toEqual({ cleared: 0 });
    expect(t.prisma.conversations.findMany).not.toHaveBeenCalled();
  });
});

describe('T4 expiry job', () => {
  type Row = {
    id: number;
    hash: string;
    erased_at: Date | null;
    files: { file_url: string; thumb_url: string | null }[];
  };
  function sweepSvc(
    due: Row[],
    opts: { liveUses?: string[]; failPaths?: string[]; storage?: boolean } = {},
  ) {
    const tx = {
      $queryRaw: jest.fn(async () => due.map((r) => ({ id: BigInt(r.id) }))),
      messages: {
        findMany: jest.fn(async () =>
          due.map((r) => ({
            id: r.id,
            hash: r.hash,
            erased_at: r.erased_at,
            conversation: {
              hash: 'c1',
              members: [
                { user_id: 'me', left_at: null },
                { user_id: 'peer', left_at: null },
              ],
            },
            attachments: r.files,
          })),
        ),
        updateMany: jest.fn(async () => ({ count: due.length })),
      },
      message_link_previews: { deleteMany: jest.fn(async () => ({})) },
      message_polls: { deleteMany: jest.fn(async () => ({})) },
      message_reactions: { deleteMany: jest.fn(async () => ({})) },
      message_mentions: { deleteMany: jest.fn(async () => ({})) },
      message_saves: { deleteMany: jest.fn(async () => ({})) },
      message_attachments: { updateMany: jest.fn(async () => ({})) },
    };
    const after = {
      attachments: jest.fn((x: unknown) => x),
      messages: jest.fn((x: unknown) => x),
    };
    const prisma = {
      $transaction: jest.fn(async (arg: any) =>
        typeof arg === 'function' ? arg(tx) : Promise.all(arg),
      ),
      message_attachments: {
        findMany: jest.fn(async () =>
          (opts.liveUses ?? []).map((file_url) => ({
            file_url,
            thumb_url: null,
          })),
        ),
        updateMany: after.attachments,
      },
      messages: { updateMany: after.messages },
    };
    const removeStored = jest.fn(async (paths: string[]) => ({
      removed: paths.filter((p) => !(opts.failPaths ?? []).includes(p)),
      failed: paths.filter((p) => (opts.failPaths ?? []).includes(p)),
    }));
    const ev = events();
    const svc = new DisappearingService(
      prisma as never,
      ev as never,
      opts.storage === false ? undefined : ({ removeStored } as never),
    );
    return { svc, tx, prisma, after, removeStored, ev };
  }

  it('nothing due: one probe, no writes', async () => {
    const t = sweepSvc([]);
    expect(await t.svc.sweepOnce(NOW)).toEqual({
      picked: 0,
      erased: 0,
      files_removed: 0,
      files_failed: 0,
    });
    expect(t.tx.messages.updateMany).not.toHaveBeenCalled();
  });

  it('the probe takes due rows only, oldest first, 200 at most, skipping rows another instance holds', async () => {
    const t = sweepSvc([]);
    await t.svc.sweepOnce(NOW);
    const [strings, ...values] = t.tx.$queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const sql = strings.join('?').replace(/\s+/g, ' ');
    expect(sql).toContain('WHERE expires_at IS NOT NULL AND expires_at <= ?');
    expect(sql).toContain('ORDER BY expires_at');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(values[0]).toBe(NOW);
    expect(JSON.stringify(values[1])).toContain(String(SWEEP_BATCH));
  });

  it('erases text + key, pin, contact, sticker; deletes preview, poll, reactions, mentions, saves; keeps the row and attachment metadata', async () => {
    const t = sweepSvc([
      { id: 1, hash: 'm1', erased_at: null, files: [] },
      { id: 2, hash: 'm2', erased_at: null, files: [] },
    ]);
    const r = await t.svc.sweepOnce(NOW);
    expect(r).toMatchObject({ picked: 2, erased: 2 });
    const calls = t.tx.messages.updateMany.mock.calls.map((c: any) => c[0]);
    expect(calls[0].data).toEqual({
      message_conent: null,
      message_key: null,
      is_pinned: false,
      pinned_at: null,
      pinned_by: null,
      contact_user_id: null,
      // T3: the sticker reference goes (the stickers row and its file stay: other messages may use them)
      sticker_id: null,
      // the lease: no other instance takes them again while the files go
      expires_at: new Date(NOW.getTime() + FILE_RETRY_MS),
    });
    expect(calls[1]).toEqual({
      where: { id: { in: [1, 2] }, deleted_at: null },
      data: { deleted_at: NOW },
    });
    expect(calls[2]).toEqual({
      where: { id: { in: [1, 2] }, erased_at: null },
      data: { erased_at: NOW },
    });
    for (const m of [
      'message_link_previews',
      'message_polls',
      'message_reactions',
      'message_mentions',
      'message_saves',
    ] as const)
      expect((t.tx as any)[m].deleteMany).toHaveBeenCalledWith({
        where: { message_id: { in: [1, 2] } },
      });
    expect(t.tx.message_attachments.updateMany).toHaveBeenCalledWith({
      where: { message_id: { in: [1, 2] } },
      data: { file_name: null, waveform: null },
    });
    // nothing deletes the message row, its reads or deliveries
    expect((t.tx.messages as any).deleteMany).toBeUndefined();
    // done: expires_at cleared, so the next tick does not take them again
    expect(t.after.messages).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      data: { expires_at: null },
    });
  });

  it('members get message:expired with hashes only (no content)', async () => {
    const t = sweepSvc([{ id: 1, hash: 'm1', erased_at: null, files: [] }]);
    await t.svc.sweepOnce(NOW);
    expect(t.ev.broadcastToConversation).toHaveBeenCalledWith(
      'c1',
      ['me', 'peer'],
      'message:expired',
      { conversation_hash: 'c1', message_hashes: ['m1'] },
    );
  });

  it('files and previews are removed from storage, then the rows lose their urls', async () => {
    const t = sweepSvc([
      {
        id: 1,
        hash: 'm1',
        erased_at: null,
        files: [{ file_url: '/files/a.pdf', thumb_url: '/images/a.thumb.jpg' }],
      },
    ]);
    const r = await t.svc.sweepOnce(NOW);
    expect(t.removeStored).toHaveBeenCalledWith([
      '/files/a.pdf',
      '/images/a.thumb.jpg',
    ]);
    expect(r.files_removed).toBe(2);
    expect(t.after.attachments).toHaveBeenCalledWith({
      where: { message_id: { in: [1] } },
      data: { file_url: '', thumb_url: null },
    });
  });

  it('an object a live message still uses (a forward of it) stays in storage', async () => {
    const t = sweepSvc(
      [
        {
          id: 1,
          hash: 'm1',
          erased_at: null,
          files: [{ file_url: '/files/shared.pdf', thumb_url: null }],
        },
      ],
      { liveUses: ['/files/shared.pdf'] },
    );
    await t.svc.sweepOnce(NOW);
    expect(t.removeStored).not.toHaveBeenCalled();
    expect(t.after.messages).toHaveBeenCalledWith({
      where: { id: { in: [1] } },
      data: { expires_at: null },
    });
  });

  it('storage down: the text is already gone; that message keeps its 10-min lease, the others finish', async () => {
    const t = sweepSvc(
      [
        {
          id: 1,
          hash: 'm1',
          erased_at: null,
          files: [{ file_url: '/files/x.pdf', thumb_url: null }],
        },
        { id: 2, hash: 'm2', erased_at: null, files: [] },
      ],
      { failPaths: ['/files/x.pdf'] },
    );
    const r = await t.svc.sweepOnce(NOW);
    expect(r.files_failed).toBe(1);
    expect(t.after.messages).toHaveBeenCalledWith({
      where: { id: { in: [2] } },
      data: { expires_at: null },
    });
    // message 1 keeps the lease set in the erase transaction (tried again in 10 min)
    expect(t.after.messages).toHaveBeenCalledTimes(1);
  });

  it('a re-run on a batch erased before a crash is harmless: erased count 0, same writes', async () => {
    const t = sweepSvc([{ id: 1, hash: 'm1', erased_at: NOW, files: [] }]);
    const r = await t.svc.sweepOnce(NOW);
    expect(r).toMatchObject({ picked: 1, erased: 0 });
  });

  it('tick: one pass at a time; loops while batches are full', async () => {
    const t = sweepSvc([]);
    const spy = jest
      .spyOn(t.svc, 'sweepOnce')
      .mockResolvedValueOnce({
        picked: SWEEP_BATCH,
        erased: SWEEP_BATCH,
        files_removed: 0,
        files_failed: 0,
      })
      .mockResolvedValueOnce({
        picked: 3,
        erased: 3,
        files_removed: 0,
        files_failed: 0,
      });
    const [a, b] = await Promise.all([t.svc.tick(), t.svc.tick()]);
    expect(b).toBeNull();
    expect(a).toMatchObject({ picked: SWEEP_BATCH + 3 });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('CHAT_DISAPPEAR_SWEEP_MS: default 30 s, off/0 = none, out of range = default', () => {
    expect(sweepPollMs({})).toBe(30_000);
    expect(sweepPollMs({ CHAT_DISAPPEAR_SWEEP_MS: 'off' })).toBeNull();
    expect(sweepPollMs({ CHAT_DISAPPEAR_SWEEP_MS: '0' })).toBeNull();
    expect(sweepPollMs({ CHAT_DISAPPEAR_SWEEP_MS: '5000' })).toBe(5000);
    expect(sweepPollMs({ CHAT_DISAPPEAR_SWEEP_MS: '10' })).toBe(30_000);
  });
});
