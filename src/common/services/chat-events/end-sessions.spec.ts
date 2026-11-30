import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { Server } from 'socket.io';
import { RevokeSessionDto } from '../../../modules/auth/login/login.model';
import { ChatGateway } from '../../../modules/chat/chat.gateway';
import { sessionRecheckSeconds } from '../session-check/session-check.service';
import { ChatEventsService, SESSION_ENDED_EVENT } from './chat-events.service';

// P1b2: an ended OMS session closes its open sockets at once (api revoke push), with a periodic re-check backstop.

type Fake = {
  data: { user?: { id: string; oauth_client_id: number }; sid?: string };
  emit: jest.Mock;
  disconnect: jest.Mock;
  connected: boolean;
};
const sock = (user: string | null, client: number, sid?: string): Fake => ({
  data: user ? { user: { id: user, oauth_client_id: client }, sid } : {},
  emit: jest.fn(),
  disconnect: jest.fn(),
  connected: true,
});

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

describe('ChatEventsService.endSessions', () => {
  const setup = (sockets: Fake[]) => {
    const rooms: string[] = [];
    const server = {
      in: (room: string) => {
        rooms.push(room);
        return { fetchSockets: async () => sockets };
      },
    };
    const e = new ChatEventsService();
    e.setServer(server as unknown as Server);
    return { e, rooms };
  };

  it('ends only the sockets of that sid for this client, with SESSION_ENDED first', async () => {
    const a = sock('u1', 3, 'sidAAAAAAAAAAAAAAAA');
    const b = sock('u1', 3, 'sidBBBBBBBBBBBBBBBB');
    const other = sock('u1', 4, 'sidAAAAAAAAAAAAAAAA');
    const { e, rooms } = setup([a, b, other]);
    expect(await e.endSessions('u1', 3, 'sidAAAAAAAAAAAAAAAA')).toBe(1);
    expect(rooms).toEqual(['user:u1']);
    expect(a.emit).toHaveBeenCalledWith('exception', SESSION_ENDED_EVENT);
    expect(a.disconnect).toHaveBeenCalledWith(true);
    expect(b.disconnect).not.toHaveBeenCalled();
    expect(other.disconnect).not.toHaveBeenCalled();
  });

  it('without sid: every socket of the user for this client, never another client', async () => {
    const a = sock('u1', 3, 'sidAAAAAAAAAAAAAAAA');
    const b = sock('u1', 3);
    const other = sock('u1', 4);
    const { e } = setup([a, b, other]);
    expect(await e.endSessions('u1', 3)).toBe(2);
    expect(other.disconnect).not.toHaveBeenCalled();
  });

  it('no server yet: 0', async () => {
    expect(await new ChatEventsService().endSessions('u1', 3)).toBe(0);
  });
});

describe('RevokeSessionDto', () => {
  it.each([
    [{ user_id: 'o1' }, 0],
    [{ user_id: 'o1', sid: 'a'.repeat(43) }, 0],
    [{}, 1],
    [{ user_id: 'o1', sid: 'short' }, 1],
    [{ user_id: 'x'.repeat(256) }, 1],
  ])('%j: %d errors', (body, n) => {
    expect(validateSync(plainToInstance(RevokeSessionDto, body)).length).toBe(
      n,
    );
  });
});

describe('sessionRecheckSeconds', () => {
  it('120 by default, 30..3600 allowed, off only outside production', () => {
    expect(sessionRecheckSeconds({})).toBe(120);
    expect(sessionRecheckSeconds({ CHAT_SESSION_RECHECK_SEC: '60' })).toBe(60);
    expect(sessionRecheckSeconds({ CHAT_SESSION_RECHECK_SEC: '5' })).toBe(120);
    expect(sessionRecheckSeconds({ CHAT_SESSION_RECHECK_SEC: 'off' })).toBe(0);
    expect(
      sessionRecheckSeconds({
        CHAT_SESSION_RECHECK_SEC: 'off',
        NODE_ENV: 'production',
      }),
    ).toBe(120);
  });
});

describe('ChatGateway.recheckSockets', () => {
  const gw = (answers: Record<string, string>) => {
    const g = Object.create(ChatGateway.prototype) as unknown as {
      sessionCheck: { check: jest.Mock };
      chatEventsService: { runSessionEnded: jest.Mock };
      logger: Logger;
      rechecking: boolean;
      recheckSockets: ChatGateway['recheckSockets'];
    };
    g.sessionCheck = {
      check: jest.fn(async (_u: string, sid?: string) => answers[sid ?? '']),
    };
    g.chatEventsService = { runSessionEnded: jest.fn(async () => undefined) };
    g.logger = new Logger('t');
    g.rechecking = false;
    return g;
  };
  const ns = (sockets: Fake[]) =>
    ({
      sockets: new Map(sockets.map((s, i) => [String(i), s])),
    }) as unknown as Server;

  it('closes revoked and sid-less sockets; keeps live ones and keeps all when the api is down', async () => {
    const live = sock('u1', 3, 'live');
    const gone = sock('u2', 3, 'gone');
    const down = sock('u3', 3, 'down');
    const nosid = sock('u4', 3);
    const anon = sock(null, 3);
    const g = gw({
      live: 'active',
      gone: 'revoked',
      down: 'unavailable',
      '': 'no_sid',
    });
    expect(await g.recheckSockets(ns([live, gone, down, nosid, anon]))).toBe(2);
    expect(gone.emit).toHaveBeenCalledWith('exception', SESSION_ENDED_EVENT);
    expect(gone.disconnect).toHaveBeenCalledWith(true);
    expect(nosid.disconnect).toHaveBeenCalled();
    expect(live.disconnect).not.toHaveBeenCalled();
    expect(down.disconnect).not.toHaveBeenCalled();
    expect(g.sessionCheck.check).toHaveBeenCalledTimes(4);
    // calls C0 (G13): each closed user's live calls end too (P2P media outlives the socket)
    expect(g.chatEventsService.runSessionEnded).toHaveBeenCalledTimes(2);
    expect(g.chatEventsService.runSessionEnded).toHaveBeenCalledWith('u2');
    expect(g.chatEventsService.runSessionEnded).toHaveBeenCalledWith('u4');
  });

  it('one pass at a time', async () => {
    const g = gw({});
    g.rechecking = true;
    expect(await g.recheckSockets(ns([sock('u1', 3, 'x')]))).toBe(0);
    expect(g.sessionCheck.check).not.toHaveBeenCalled();
  });
});
