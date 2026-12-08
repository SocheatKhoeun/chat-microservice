import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RequestLogMiddleware } from './request-log.middleware';

describe('RequestLogMiddleware', () => {
  let log: jest.SpyInstance;
  let next: jest.Mock;

  const logged = () => (log.mock.calls as string[][])[0][0];

  const run = (
    request: Record<string, unknown>,
    response: Record<string, unknown> = {},
  ) => {
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableFinished: true,
      ...response,
    });

    const req = Object.assign(request, {
      method: 'POST',
      originalUrl: '/api/v1/conversations/abc',
      ip: '127.0.0.1',
      ...request,
    });

    new RequestLogMiddleware().use(
      req as unknown as Request,
      res as unknown as Response,
      next as NextFunction,
    );

    return res;
  };

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    next = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs once the response closes', () => {
    const res = run({});

    expect(next).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();

    res.emit('close');

    expect(log).toHaveBeenCalledTimes(1);
    expect(logged()).toMatch(
      /^POST \/api\/v1\/conversations\/abc 200 \d+ms user=- client=- ip=127\.0\.0\.1$/,
    );
  });

  it('uses the oauth client on the login route', () => {
    const res = run({ oauthClient: { client_id: 'mobile-app' } });

    res.emit('close');

    expect(logged()).toContain('client=mobile-app');
  });

  it('reads the jwt user and client the guard attaches after the middleware ran', () => {
    const request: Record<string, unknown> = {};
    const res = run(request);

    Object.assign(request, {
      user: { id: 7 },
      token: { sub: '7', client_id: 3 },
    });
    res.emit('close');

    expect(logged()).toContain('user=7 client=3');
  });

  it('leaves out the query string and the body', () => {
    const res = run({
      originalUrl: '/api/v1/conversations/search/messages?q=secret',
      body: { content: 'private message' },
    });

    res.emit('close');

    expect(logged()).toContain(
      'POST /api/v1/conversations/search/messages 200',
    );
    expect(logged()).not.toContain('secret');
    expect(logged()).not.toContain('private message');
  });

  // release-sec-pass (2026-12-08): a chat file address carries its ticket (viewer, OMS session, HMAC) in the path. The
  // ticket opens the file while that session is live, so the log shows a mark in its place, never the ticket.
  it('leaves out the ticket of a file address (it opens the file while its session is live)', () => {
    const ticket = `${Buffer.from('officer-1').toString('base64url')}.${'s'.repeat(32)}.ab12cd34.${'m'.repeat(22)}`;
    const res = run({
      method: 'GET',
      originalUrl: `/api/v1/attachments/f/${ticket}/chat/2026/12/a.jpg?x=1`,
    });

    res.emit('close');

    expect(logged()).toContain(
      'GET /api/v1/attachments/f/[ticket]/chat/2026/12/a.jpg 200',
    );
    expect(logged()).not.toContain(ticket);
    expect(logged()).not.toContain('s'.repeat(32));
  });

  it('marks requests the client aborted', () => {
    const res = run({}, { writableFinished: false });

    res.emit('close');

    expect(logged()).toContain(' aborted ');
  });
});
