/**
 * P2 route order: DELETE/PATCH v1/conversations/:conversation_hash/:message_hash (MessagesController) would match
 * DELETE v1/conversations/:hash/draft if MessagesModule registered first (the live smoke caught a 404 there).
 * The test checks AppModule lists PersonalModule before MessagesModule, then mounts the controllers in that order.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessagesController } from '../messages/messages.controller';
import { MessagesService } from '../messages/messages.service';
import { ScheduledMessagesService } from '../messages/scheduled-messages.service';
import { PollsService } from '../messages/polls.service';
import { MediaGalleryService } from '../messages/media-gallery.service';
import { PersonalController } from './personal.controller';
import { PersonalService } from './personal.service';

// the real guard imports 'src/...' paths jest cannot map; this stand-in signs every call in as "me"
jest.mock('../../common/guards/oauth-jwt/oauth-jwt.guard', () => ({
  OauthJwtGuard: class {
    canActivate(c: any) {
      c.switchToHttp().getRequest().user = { id: 'me' };
      return true;
    }
  },
}));

// a service stand-in: every method is a jest.fn; not thenable and no lifecycle hooks, so Nest does not await it
const mockOf = () =>
  new Proxy({} as Record<string, jest.Mock>, {
    get: (t, k) =>
      typeof k !== 'string' || k === 'then' || /^(on|before)[A-Z]/.test(k)
        ? undefined
        : (t[k] ??= jest.fn(async () => ({}))),
  });

describe('P2 routes win over the message routes', () => {
  let app: INestApplication;
  const personal = mockOf();
  const messages = mockOf();

  beforeAll(async () => {
    // AppModule itself is not imported (jest has no mapping for its 'src/...' imports): its imports array is read
    const src = readFileSync(join(__dirname, '../../app.module.ts'), 'utf8');
    const imports = /imports:\s*\[([\s\S]*?)\]/.exec(src)![1];
    const at = (name: string) =>
      imports.search(new RegExp(`^\\s*${name},`, 'm'));
    expect(at('PersonalModule')).toBeGreaterThan(-1);
    expect(at('MessagesModule')).toBeGreaterThan(at('PersonalModule'));
    const order = [PersonalController, MessagesController];
    const mod = await Test.createTestingModule({
      controllers: order as never[],
      providers: [
        { provide: PersonalService, useValue: personal },
        { provide: MessagesService, useValue: messages },
        { provide: ScheduledMessagesService, useValue: {} },
        { provide: MediaGalleryService, useValue: {} },
        {
          provide: PollsService,
          useValue: { withViews: (_u: string, l: unknown) => l },
        },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app?.close());

  it('DELETE v1/conversations/:hash/draft reaches the draft, not "delete message draft"', async () => {
    const r = await request(app.getHttpServer()).delete(
      '/v1/conversations/c1/draft?topic_hash=t1',
    );
    expect(r.status).toBe(204);
    expect(personal.deleteDraft).toHaveBeenCalledWith('me', 'c1', 't1');
    expect(Object.values(messages).some((f) => f.mock.calls.length)).toBe(
      false,
    );
  });

  it('GET and PUT draft reach the draft too; a real message delete still reaches messages', async () => {
    await request(app.getHttpServer()).get('/v1/conversations/c1/draft');
    expect(personal.getDraft).toHaveBeenCalledWith('me', 'c1', undefined);
    await request(app.getHttpServer())
      .put('/v1/conversations/c1/draft')
      .send({ text: 'x' });
    expect(personal.putDraft).toHaveBeenCalled();
    const before = personal.deleteDraft.mock.calls.length;
    await request(app.getHttpServer()).delete('/v1/conversations/c1/m-abc');
    expect(personal.deleteDraft.mock.calls.length).toBe(before);
    expect(Object.values(messages).some((f) => f.mock.calls.length)).toBe(true);
  });
});
