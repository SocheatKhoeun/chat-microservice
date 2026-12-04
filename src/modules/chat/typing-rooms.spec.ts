import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { ForbiddenException } from '@nestjs/common';
import { Server, type Socket } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import {
  conversationRoom,
  userRoom,
} from '../../common/services/chat-events/chat-events.service';
import { ChatGateway, typingRooms } from './chat.gateway';

// chat-typing-user-rooms (G 2026-12-05): typing:start/stop reach the conversation room AND each other active member's
// user room (the /messages list), once per socket, never a non-member or a member who left; same payload.
// Proven on a real socket.io server and clients.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CONV = 'conv-1';
const members = [
  { user_id: 'a', left_at: null },
  { user_id: 'b', left_at: null },
  { user_id: 'c', left_at: null },
  { user_id: 'gone', left_at: new Date() },
];

describe('typingRooms', () => {
  it('the conversation room + other active members, never the typer or a leaver', () => {
    expect(typingRooms({ hash: CONV, members }, 'a')).toEqual([
      conversationRoom(CONV),
      userRoom('b'),
      userRoom('c'),
    ]);
  });
});

describe('typing on a real socket.io server', () => {
  let http: HttpServer;
  let server: Server;
  let url: string;
  const clients: ClientSocket[] = [];
  const serverSockets = new Map<string, Socket>();
  let g: ChatGateway;

  beforeAll(async () => {
    http = createServer();
    server = new Server(http);
    const nsp = server.of('/chat');
    g = Object.create(ChatGateway.prototype) as ChatGateway;
    Object.assign(g, {
      markOffline: () => Promise.resolve(),
      conversationsService: {
        assertMembership: (hash: string, userId: string) => {
          if (
            hash !== CONV ||
            !members.some((m) => m.user_id === userId && !m.left_at)
          )
            return Promise.reject(new ForbiddenException('not a member'));
          return Promise.resolve({ hash, members });
        },
      },
    });
    nsp.on('connection', (s) => {
      const { user, joinConv, name } = s.handshake.auth as {
        user: string;
        joinConv: boolean;
        name: string;
      };
      (s.data as { user?: { id: string } }).user = { id: user };
      void s.join(userRoom(user));
      if (joinConv) void s.join(conversationRoom(CONV));
      serverSockets.set(name, s);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/chat`;
  });
  afterAll(async () => {
    for (const c of clients) c.close();
    await server.close();
  });

  const connect = async (name: string, user: string, joinConv: boolean) => {
    const c = ioClient(url, {
      auth: { user, joinConv, name },
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(c);
    const got: { event: string; payload: unknown }[] = [];
    c.onAny((event: string, payload: unknown) => got.push({ event, payload }));
    await new Promise<void>((r) => c.on('connect', () => r()));
    await sleep(50);
    return { c, got };
  };

  it('start/stop reach the open chat and every other member list once; not the typer, a leaver or an outsider', async () => {
    const a = await connect('a1', 'a', true);
    const a2 = await connect('a2', 'a', false); // the typer's other tab (list page)
    const bList = await connect('b1', 'b', false); // B on /messages: user room only
    const cOpen = await connect('c1', 'c', true); // C has the chat open: both rooms
    const gone = await connect('g1', 'gone', false);
    const out = await connect('x1', 'outsider', false);
    const sa = serverSockets.get('a1')!;

    const ack = await g.onTypingStart(sa as never, { conversation_hash: CONV });
    expect(ack).toEqual({ success: true, data: { conversation_hash: CONV } });
    await sleep(100);
    const start = {
      event: 'typing:start',
      payload: { conversation_hash: CONV, user_id: 'a' },
    };
    expect(bList.got).toEqual([start]);
    expect(cOpen.got).toEqual([start]); // once, though in both rooms
    expect(a.got).toEqual([]);
    expect(a2.got).toEqual([]);
    expect(gone.got).toEqual([]);
    expect(out.got).toEqual([]);

    await g.onTypingStop(sa as never, { conversation_hash: CONV });
    await sleep(100);
    const stop = {
      event: 'typing:stop',
      payload: { conversation_hash: CONV, user_id: 'a' },
    };
    expect(bList.got).toEqual([start, stop]);
    expect(cOpen.got).toEqual([start, stop]);
    expect(out.got).toEqual([]);

    // disconnect while typing: the stop reaches the same member lists
    await g.onTypingStart(sa as never, { conversation_hash: CONV });
    await sleep(100);
    await g.handleDisconnect(sa as never);
    await sleep(100);
    expect(bList.got.slice(2)).toEqual([start, stop]);
    expect(cOpen.got.slice(2)).toEqual([start, stop]);
    expect(out.got).toEqual([]);
  });

  it('a non-member typing is refused and nobody hears it', async () => {
    const b = await connect('b2', 'b', false);
    await connect('o2', 'outsider2', false);
    const so = serverSockets.get('o2')!;
    const ack = await g.onTypingStart(so as never, { conversation_hash: CONV });
    expect(ack.success).toBe(false);
    const bad = await g.onTypingStart(so as never, { conversation_hash: '' });
    expect(bad.success).toBe(false);
    await sleep(100);
    expect(b.got).toEqual([]);
  });
});
