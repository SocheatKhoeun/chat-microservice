import { BadRequestException } from '@nestjs/common';
import type { StickerRole } from '../../common/services/sticker-role/sticker-role.service';
import type { StickerActor } from './stickers.service';

/**
 * t3-platform-admin-officer (CEO Yes (b) 2026-12-05): the OMS api calls chat's trusted-client sticker routes for a
 * web admin, who has no chat user (no officer row). The api has already checked the web session and says who acts
 * and as what, in three headers chat trusts only behind the trusted-client guard:
 *   x-oms-actor         the web user id (audit, created_by "web:<id>", rate limits)
 *   x-oms-sticker-role  platform (the OMS packs) | org (one organization's packs)
 *   x-oms-org-id        that organization (org only)
 * The images in the answers carry a file ticket for an admin viewer ("~sticker-admin:..."), which opens only the
 * packs that role manages; no chat user id starts with "~".
 */
export const ADMIN_VIEWER_PREFIX = '~sticker-admin:';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type AdminViewer = { scope: 'oms' } | { scope: 'org'; org: string };

export function adminViewer(viewerId: string): AdminViewer | null {
  if (!viewerId.startsWith(ADMIN_VIEWER_PREFIX)) return null;
  const rest = viewerId.slice(ADMIN_VIEWER_PREFIX.length);
  if (rest === 'oms') return { scope: 'oms' };
  const m = /^org:(.+)$/.exec(rest);
  return m && ID_RE.test(m[1]) ? { scope: 'org', org: m[1] } : null;
}

const header = (h: Record<string, unknown>, k: string) => {
  const v = h[k];
  return typeof v === 'string' ? v.trim() : '';
};

/** The actor the api named, or 400 (never a guess: a missing or bad header is refused). */
export function stickerAdminActor(
  headers: Record<string, unknown>,
): StickerActor {
  const actor = header(headers, 'x-oms-actor');
  const kind = header(headers, 'x-oms-sticker-role');
  const org = header(headers, 'x-oms-org-id');
  const bad = () =>
    new BadRequestException({
      statusCode: 400,
      code: 'STICKER_ACTOR',
      message:
        'The sticker admin request does not say who acts!||សំណើគ្រប់គ្រងស្ទីគ័រមិនបញ្ជាក់អ្នកធ្វើសកម្មភាពទេ!',
    });
  if (!ID_RE.test(actor)) throw bad();
  let role: StickerRole;
  let viewer: string;
  if (kind === 'platform' && !org) {
    role = { org_id: null, platform_admin: true, org_admin: false };
    viewer = `${ADMIN_VIEWER_PREFIX}oms`;
  } else if (kind === 'org' && ID_RE.test(org)) {
    role = { org_id: org, platform_admin: false, org_admin: true };
    viewer = `${ADMIN_VIEWER_PREFIX}org:${org}`;
  } else throw bad();
  return { id: `web:${actor}`, role, viewer };
}
