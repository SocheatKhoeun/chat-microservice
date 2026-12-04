/**
 * T4 disappearing messages (CEO Yes 2026-12-05): direct chats only. A chat has one timer (conversations
 * disappear_after_s); every message sent while it is on is stamped messages.expires_at = sent + timer, and the expiry
 * job erases it then. A timer change applies to later messages only; turning it off never extends a stamped one.
 *
 * CHAT_DISAPPEARING=on turns the setting routes and the stamping on; anything else = off (routes 404, no new stamp,
 * the timer reads null). The expiry job runs whatever the flag says, so an expiry already promised is always kept.
 */
import { conversation_type } from '../../../generated/prisma/client';

/** The timers a chat may have, in seconds: 1 day, 1 week, 1 month (PM 2026-12-05: one constant, one-line change). */
export const DISAPPEAR_SECONDS: readonly number[] = [86400, 604800, 2592000];

export const disappearingEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.CHAT_DISAPPEARING?.trim().toLowerCase() === 'on';

export const isDisappearSeconds = (v: unknown): v is number =>
  typeof v === 'number' && DISAPPEAR_SECONDS.includes(v);

type TimedChat = {
  type: conversation_type | null;
  disappear_after_s?: number | null;
};

/** The chat's timer as clients see it: null when off, not direct, not an allowed value, or the flag is off. */
export function chatTimer(
  conversation: TimedChat,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  if (!disappearingEnabled(env)) return null;
  if (conversation.type !== conversation_type.direct) return null;
  const s = conversation.disappear_after_s;
  return isDisappearSeconds(s) ? s : null;
}

/** expires_at for a message sent into this chat now (null = it never expires). */
export function expiryFor(
  conversation: TimedChat,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Date | null {
  const s = chatTimer(conversation, env);
  return s ? new Date(now.getTime() + s * 1000) : null;
}

/**
 * A forward: the copy expires at the earlier of the source's own expiry (always kept, whatever the flag: a copy never
 * outlives its original) and the target chat's timer.
 */
export function forwardExpiry(
  sourceExpiresAt: Date | null | undefined,
  target: TimedChat,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Date | null {
  const own = expiryFor(target, now, env);
  const src = sourceExpiresAt ?? null;
  if (!own) return src;
  if (!src) return own;
  return src.getTime() <= own.getTime() ? src : own;
}
