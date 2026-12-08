import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

/**
 * chat-file-links: the file addresses a request hands out carry the OMS session of that request (file-ticket.util.ts).
 * The REST token (set by OauthJwtGuard, which runs before interceptors) or the socket's handshake token names it; the
 * readers are lazy, because a socket may still be authenticating when its event arrives.
 */
export type FileTicketRequest = {
  userId: () => string | undefined;
  sid: () => string | undefined;
};
export const fileTicketSession = new AsyncLocalStorage<FileTicketRequest>();

/** The sid for a ticket of this viewer: only the requester's own session, never somebody else's; none outside a request. */
export function requestSidFor(viewerId: string): string | undefined {
  const r = fileTicketSession.getStore();
  if (!r || r.userId() !== viewerId) return undefined;
  return r.sid();
}

type WithToken = { token?: { sid?: string }; user?: { id?: string } };
type WithData = { data?: { sid?: string; user?: { id?: string } } };

@Injectable()
export class FileTicketSessionInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    let store: FileTicketRequest;
    if (context.getType() === 'http') {
      const req = context.switchToHttp().getRequest<WithToken>();
      store = { userId: () => req?.user?.id, sid: () => req?.token?.sid };
    } else if (context.getType() === 'ws') {
      const client = context.switchToWs().getClient<WithData>();
      store = {
        userId: () => client?.data?.user?.id,
        sid: () => client?.data?.sid,
      };
    } else return next.handle();
    // Nest binds the handler's async context when handle() is called, so the handler runs inside this store
    return fileTicketSession.run(store, () => next.handle());
  }
}
