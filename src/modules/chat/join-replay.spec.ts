import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Server } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import {
  ChatEventsService,
  JOIN_REPLAY_MAX,
  JOIN_REPLAY_MS,
  JOIN_REPLAY_PER_SOCKET,
  joinReplayOn,
} from '../../common/services/chat-events/chat-events.service';
import { signChatToken } from '../../common/utils/chat-token.util';
import { ChatGateway } from './chat.gateway';

// chat-join-gap (PM 2026-12-02): chat accepts a socket at once and joins it to its user room only after
// authenticate() (the OMS session check took 0.6-2.8 s on a busy localhost). A message:new pushed in that window was
// lost live. Proven here on a real socket.io server and client with a session check that answers 1.2 s late.

const SECRET = 'join-replay-spec-secret-not-a-real-key';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

type Harness = {
  url: string;
  events: ChatEventsService;
  close: () => Promise<void>;
  token: (sub: string) => Promise<string>;
  sessionAnswer: { value: string };
};

async function harness(checkDelayMs = 1200): Promise<Harness> {
  const http: HttpServer = createServer();
  const server = new Server(http);
  const nsp = server.of('/chat');
  const events = new ChatEventsService();
  events.setServer(nsp as unknown as Server);
  const jwt = new JwtService();
  const sessionAnswer = { value: 'active' };
  const g = Object.create(ChatGateway.prototype) as Record<string, unknown> &
    ChatGateway;
  Object.assign(g, {
    jwtService: jwt,
    settingService: { getSecret: () => Promise.resolve(SECRET) },
    prismaService: {
      users: {
        findUnique: ({ where }: { where: { id: string } }) =>
          Promise.resolve({ id: where.id, oauth_client_id: 3 }),
      },
    },
    sessionCheck: {
      check: async () => {
        await sleep(checkDelayMs);
        return sessionAnswer.value;
      },
    },
    chatEventsService: events,
    logger: new Logger('join-replay-spec'),
    onlineSocketCounts: new Map(),
    markOnline: () => Promise.resolve(),
    // like chat: the presence list is the last step of authenticate(), after the room join
    sendPresenceSnapshot: (client: { emit: (e: string, p: unknown) => void }) =>
      Promise.resolve(void client.emit('presence:list', [])),
  });
  nsp.on('connection', (s) => g.handleConnection(s as never));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/chat`,
    events,
    sessionAnswer,
    token: (sub) =>
      signChatToken(
        jwt,
        { sub, client_id: 3, sid: 'sid-join-replay-spec-0001' },
        SECRET,
        600,
      ),
    // socket.io closes the http server too
    close: () => new Promise<void>((r) => void server.close(() => r())),
  };
}

/** Connects as `sub` and records every message:new id it gets, and when presence:list (the join) came. */
async function client(h: Harness, sub: string) {
  const got: number[] = [];
  const state = { joined: false, refused: '' };
  const s: ClientSocket = ioClient(h.url, {
    auth: { token: await h.token(sub) },
    transports: ['websocket'],
    reconnection: false,
  });
  s.on('message:new', (m: { id: number }) => got.push(m.id));
  s.on('presence:list', () => (state.joined = true));
  s.on('exception', (e: { code?: string }) => (state.refused = e?.code ?? 'x'));
  await new Promise<void>((r) => s.on('connect', () => r()));
  return { s, got, state };
}

const push = (h: Harness, id: number, members: string[]) =>
  h.events.broadcastToConversation('h1', members, 'message:new', {
    id,
    content: `synthetic ${id}`,
  });

async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met in time');
    await sleep(10);
  }
}

describe('chat-join-gap: message:new pushed between accept and room join', () => {
  const saved = process.env.CHAT_JOIN_REPLAY;
  afterEach(() => {
    if (saved === undefined) delete process.env.CHAT_JOIN_REPLAY;
    else process.env.CHAT_JOIN_REPLAY = saved;
  });

  it('a 1.2 s late join still gets each message exactly once, in order; never another user’s or an older one', async () => {
    delete process.env.CHAT_JOIN_REPLAY;
    const h = await harness(1200);
    try {
      push(h, 1, ['A', 'B']); // before B's socket: in its REST history, not replayed
      const b = await client(h, 'B');
      await sleep(300);
      push(h, 2, ['A', 'B']); // in the gap
      push(h, 9, ['A', 'C']); // in the gap, not B's conversation
      await sleep(400);
      push(h, 3, ['A', 'B']); // in the gap
      expect(b.state.joined).toBe(false); // still in authenticate()
      await until(() => b.state.joined);
      push(h, 4, ['A', 'B']); // after the join: live
      await until(() => b.got.includes(4));
      await sleep(100);
      expect(b.got).toEqual([2, 3, 4]);
      b.s.close();
    } finally {
      await h.close();
    }
  });

  it('without the replay (CHAT_JOIN_REPLAY=off) the gap loses them: the bug this fixes', async () => {
    process.env.CHAT_JOIN_REPLAY = 'off';
    const h = await harness(1200);
    try {
      const b = await client(h, 'B');
      await sleep(300);
      push(h, 2, ['A', 'B']);
      await until(() => b.state.joined);
      push(h, 4, ['A', 'B']);
      await until(() => b.got.includes(4));
      await sleep(100);
      expect(b.got).toEqual([4]);
      b.s.close();
    } finally {
      await h.close();
    }
  });

  it('a refused socket (session ended) gets nothing replayed', async () => {
    delete process.env.CHAT_JOIN_REPLAY;
    const h = await harness(300);
    h.sessionAnswer.value = 'revoked';
    try {
      const b = await client(h, 'B');
      push(h, 2, ['A', 'B']);
      await until(() => b.state.refused !== '');
      await sleep(100);
      expect(b.state.refused).toBe('SESSION_ENDED');
      expect(b.got).toEqual([]);
      b.s.close();
    } finally {
      await h.close();
    }
  });

  it('two sockets of one user joining at different times: each gets its own gap once', async () => {
    delete process.env.CHAT_JOIN_REPLAY;
    const h = await harness(500);
    try {
      const b1 = await client(h, 'B');
      push(h, 2, ['A', 'B']);
      await until(() => b1.state.joined);
      const b2 = await client(h, 'B');
      push(h, 3, ['A', 'B']); // b1 live, b2 in its gap
      await until(() => b2.state.joined);
      push(h, 4, ['A', 'B']);
      await until(() => b1.got.includes(4) && b2.got.includes(4));
      await sleep(100);
      expect(b1.got).toEqual([2, 3, 4]);
      expect(b2.got).toEqual([3, 4]);
      b1.s.close();
      b2.s.close();
    } finally {
      await h.close();
    }
  });
});

type Recording = {
  recordNew: (m: string[], p: unknown, now?: number) => void;
};
/** The private recordNew of one ChatEventsService, typed. */
const recorder =
  (e: ChatEventsService) =>
  (m: string[], p: unknown, now?: number): void =>
    (e as unknown as Recording).recordNew(m, p, now);

describe('chat-list-join-gap: socket:joined', () => {
  /** Every event of one socket, in order. */
  async function listen(h: Harness, sub: string) {
    const names: string[] = [];
    const joined: unknown[] = [];
    const s: ClientSocket = ioClient(h.url, {
      auth: { token: await h.token(sub) },
      transports: ['websocket'],
      reconnection: false,
    });
    s.onAny((name: string, p: unknown) => {
      names.push(name);
      if (name === 'socket:joined') joined.push(p);
    });
    await new Promise<void>((r) => s.on('connect', () => r()));
    return { s, names, joined };
  }

  it('comes once, empty, after the replay and before the presence list; what is pushed after it arrives live', async () => {
    const h = await harness(400);
    try {
      const b = await listen(h, 'B');
      h.events.broadcastToConversation('h1', ['B'], 'conversation:updated', {}); // in the gap: lost, the list has it
      push(h, 2, ['A', 'B']); // in the gap: replayed
      await until(() => b.names.includes('socket:joined'));
      h.events.broadcastToConversation('h1', ['B'], 'conversation:updated', {});
      await until(() => b.names.includes('conversation:updated'));
      expect(b.names).toEqual([
        'message:new',
        'socket:joined',
        'presence:list',
        'conversation:updated',
      ]);
      expect(b.joined).toEqual([{}]);
      b.s.close();
    } finally {
      await h.close();
    }
  });

  it('goes to the joining socket only: not to the user’s other socket, nor to anyone else', async () => {
    const h = await harness(50);
    try {
      const b1 = await listen(h, 'B');
      const c = await listen(h, 'C');
      await until(() => b1.joined.length === 1 && c.joined.length === 1);
      const b2 = await listen(h, 'B');
      await until(() => b2.joined.length === 1);
      await sleep(100);
      expect([b1.joined.length, c.joined.length]).toEqual([1, 1]);
      for (const x of [b1, b2, c]) x.s.close();
    } finally {
      await h.close();
    }
  });

  it('a refused socket never gets it', async () => {
    const h = await harness(50);
    h.sessionAnswer.value = 'revoked';
    try {
      const b = await listen(h, 'B');
      await until(() => b.names.includes('exception'));
      await sleep(100);
      expect(b.names).toEqual(['exception']);
      b.s.close();
    } finally {
      await h.close();
    }
  });
});

describe('ChatEventsService.missedNew bounds', () => {
  it('only pushes after the accept and up to the join, of that user', () => {
    const e = new ChatEventsService();
    const rec = recorder(e);
    rec(['B'], 1);
    const accept = e.pushSeq();
    rec(['B'], 2);
    rec(['C'], 3);
    rec(['B', 'C'], 4);
    const join = e.pushSeq();
    rec(['B'], 5);
    expect(e.missedNew('B', accept, join)).toEqual([2, 4]);
    expect(e.missedNew('C', accept, join)).toEqual([3, 4]);
    expect(e.missedNew('B', join, join)).toEqual([]);
  });

  it('keeps JOIN_REPLAY_MS and JOIN_REPLAY_MAX at most; a socket gets JOIN_REPLAY_PER_SOCKET at most (the newest)', () => {
    const e = new ChatEventsService();
    const rec = recorder(e);
    const t0 = 1_000_000;
    rec(['B'], 'old', t0);
    rec(['B'], 'new', t0 + JOIN_REPLAY_MS + 1); // 'old' is past the window now
    expect(e.missedNew('B', 0, e.pushSeq())).toEqual(['new']);
    for (let i = 0; i < JOIN_REPLAY_MAX + 10; i++)
      rec(['B'], i, t0 + JOIN_REPLAY_MS + 2);
    const kept = (e as unknown as { recentNew: unknown[] }).recentNew.length;
    expect(kept).toBe(JOIN_REPLAY_MAX);
    const all = e.missedNew('B', 0, e.pushSeq());
    expect(all).toHaveLength(JOIN_REPLAY_PER_SOCKET);
    expect(all[all.length - 1]).toBe(JOIN_REPLAY_MAX + 9);
  });

  it('only message:new is recorded, and nothing when CHAT_JOIN_REPLAY is off', () => {
    const saved = process.env.CHAT_JOIN_REPLAY;
    try {
      const e = new ChatEventsService();
      e.broadcastToConversation('h', ['B'], 'message:read', {});
      expect(e.pushSeq()).toBe(0);
      e.broadcastToConversation('h', ['B'], 'message:new', { id: 1 });
      expect(e.pushSeq()).toBe(1);
      process.env.CHAT_JOIN_REPLAY = 'off';
      expect(joinReplayOn()).toBe(false);
      e.broadcastToConversation('h', ['B'], 'message:new', { id: 2 });
      expect(e.pushSeq()).toBe(1);
      for (const v of ['', 'on', '1', 'yes'])
        expect(joinReplayOn({ CHAT_JOIN_REPLAY: v })).toBe(true);
      for (const v of ['off', '0', 'false', 'no', ' OFF '])
        expect(joinReplayOn({ CHAT_JOIN_REPLAY: v })).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.CHAT_JOIN_REPLAY;
      else process.env.CHAT_JOIN_REPLAY = saved;
    }
  });
});
