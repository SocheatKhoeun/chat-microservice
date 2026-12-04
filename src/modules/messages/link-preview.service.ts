import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../../common/utils/message-crypto.util';
import {
  LinkPreview,
  PreviewError,
  checkUrl,
  fetchLinkPreview,
  firstUrl,
} from './link-preview.fetcher';

/**
 * P3e B20 (messages-telegram, PM rules 2026-12-05): link previews, fetched by the server (link-preview.fetcher.ts:
 * the SSRF rules) and never taken from a client.
 *
 * CHAT_LINK_PREVIEW=on turns it on; anything else (the default, CEO rule: no outside dependency on by default)
 * means no fetch at all: GET v1/link-preview answers 404 as if it did not exist and messages get no preview.
 *
 * - On send (REST, socket, scheduled, forward) and on edit, the first link of the text is previewed AFTER the
 *   message is posted (the send never waits on another site); the result is stored encrypted
 *   (message_link_previews, the messages envelope) and announced as message:link_preview to the conversation.
 *   A sender can skip it (link_preview: false).
 * - One cache per link (1 h for a preview, 10 min for a miss, 1000 links), one fetch per link at a time, at most
 *   8 fetches at once (more are skipped, not queued).
 * - Logs carry the miss code and counts only, never a link or a user.
 */
export const linkPreviewOn = (env: NodeJS.ProcessEnv = process.env) =>
  env.CHAT_LINK_PREVIEW?.trim().toLowerCase() === 'on';

export const PREVIEW_CACHE_MAX = 1000;
export const PREVIEW_HIT_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_MISS_TTL_MS = 10 * 60 * 1000;
export const PREVIEW_CONCURRENT_MAX = 8;

type Posted = {
  id: number;
  hash: string | null;
  content: string | null;
  deleted_at?: Date | null;
};
type Room = {
  hash: string;
  members: { user_id: string; left_at: Date | null }[];
};

@Injectable()
export class LinkPreviewService {
  private readonly logger = new Logger('ChatLinkPreview');
  private readonly cache = new Map<
    string,
    { at: number; preview: LinkPreview | null }
  >();
  private readonly inflight = new Map<string, Promise<LinkPreview | null>>();
  private running = 0;
  enabled = linkPreviewOn();
  fetcher: (url: string) => Promise<LinkPreview> = (url) =>
    fetchLinkPreview(url);
  now: () => number = () => Date.now();

  constructor(
    private readonly prismaService: PrismaService,
    private readonly chatEventsService: ChatEventsService,
  ) {}

  /** GET v1/link-preview: what a link would show (for the composer). 404 while the flag is off. */
  async lookup(url: string): Promise<{ link_preview: LinkPreview | null }> {
    if (!this.enabled) throw new NotFoundException();
    const u = checkUrl(url);
    return { link_preview: u ? await this.preview(u.toString()) : null };
  }

  /** The preview for one link, from the cache or one fetch (shared by everyone asking for it at the same time). */
  async preview(url: string): Promise<LinkPreview | null> {
    const key = checkUrl(url)?.toString();
    if (!key) return null;
    const hit = this.cache.get(key);
    if (hit) {
      const ttl = hit.preview ? PREVIEW_HIT_TTL_MS : PREVIEW_MISS_TTL_MS;
      if (this.now() - hit.at < ttl) {
        this.cache.delete(key);
        this.cache.set(key, hit);
        return hit.preview;
      }
      this.cache.delete(key);
    }
    const running = this.inflight.get(key);
    if (running) return running;
    if (this.running >= PREVIEW_CONCURRENT_MAX) return null;
    this.running++;
    const job = this.fetcher(key)
      .catch((e: unknown) => {
        this.logger.warn(
          `link preview miss: ${e instanceof PreviewError ? e.miss : 'error'}`,
        );
        return null;
      })
      .then((preview) => {
        this.cache.set(key, { at: this.now(), preview });
        for (const old of this.cache.keys()) {
          if (this.cache.size <= PREVIEW_CACHE_MAX) break;
          this.cache.delete(old);
        }
        return preview;
      })
      .finally(() => {
        this.running--;
        this.inflight.delete(key);
      });
    this.inflight.set(key, job);
    return job;
  }

  /** After a send: preview the text's first link, store it, tell the conversation. Never throws. */
  async attach(message: Posted, room: Room, wanted = true): Promise<boolean> {
    return (await this.store(message, room, wanted)) === 'stored';
  }

  /**
   * sec P3 #3: 'stale' = the message changed while the link was fetched (unsent, or edited to another first link):
   * nothing is stored or announced, and the newer edit's own refresh decides.
   */
  private async store(
    message: Posted,
    room: Room,
    wanted: boolean,
  ): Promise<'stored' | 'none' | 'stale'> {
    if (!this.enabled || !wanted || message.deleted_at) return 'none';
    const url = firstUrl(message.content);
    if (!url) return 'none';
    try {
      const preview = await this.preview(url);
      if (!preview) return 'none';
      if (!(await this.stillShows(message.id, url))) return 'stale';
      const sealed = encryptMessageContent(JSON.stringify(preview));
      const data = {
        payload: sealed.message_conent!,
        payload_key: sealed.message_key,
      };
      await this.prismaService.message_link_previews.upsert({
        where: { message_id: message.id },
        create: { message_id: message.id, ...data },
        update: data,
      });
      // an unsend or an edit in the moment between the check and the write: take it back, say nothing
      if (!(await this.stillShows(message.id, url))) {
        await this.prismaService.message_link_previews.deleteMany({
          where: { message_id: message.id, payload: data.payload },
        });
        return 'stale';
      }
      this.announce(room, message.hash, preview);
      return 'stored';
    } catch (e) {
      this.logger.warn(
        `link preview not stored: ${e instanceof Error ? e.name : 'error'}`,
      );
      return 'none';
    }
  }

  /** The message is still there, not unsent, and its current text's first link is still this one. */
  private async stillShows(messageId: number, url: string): Promise<boolean> {
    const now = await this.prismaService.messages.findUnique({
      where: { id: messageId },
      select: { deleted_at: true, message_conent: true, message_key: true },
    });
    return (
      !!now && !now.deleted_at && firstUrl(decryptMessageContent(now)) === url
    );
  }

  /**
   * After an edit: the new text's preview replaces the old one; with none, the old one goes and members are told.
   * sec P3 #4: wanted=false (the sender turned it off) only removes.
   */
  async refresh(message: Posted, room: Room, wanted = true): Promise<void> {
    if (!this.enabled) return;
    const r = await this.store(message, room, wanted);
    if (r !== 'none') return;
    try {
      const gone = await this.prismaService.message_link_previews.deleteMany({
        where: { message_id: message.id },
      });
      if (gone.count) this.announce(room, message.hash, null);
    } catch (e) {
      this.logger.warn(
        `link preview not removed: ${e instanceof Error ? e.name : 'error'}`,
      );
    }
  }

  private announce(
    room: Room,
    hash: string | null,
    preview: LinkPreview | null,
  ) {
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        room.hash,
        room.members.filter((m) => !m.left_at).map((m) => m.user_id),
        'message:link_preview',
        {
          conversation_hash: room.hash,
          message_hash: hash,
          link_preview: preview,
        },
      ),
    );
  }
}
