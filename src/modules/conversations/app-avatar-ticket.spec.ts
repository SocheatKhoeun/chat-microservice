/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-argument */
import {
  ConversationListItemDto,
  GroupConversationResponseDto,
  presentAvatarUrl,
} from './conversations.model';
import { ConversationsService } from './conversations.service';

/**
 * chat-app-compat B2 (PM 2026-12-05): a group photo set from the released app (or the web) is stored as the raw
 * upload path "/images/<file>", which neither client could open (app: 404 at the chat host root; web: shows only
 * http(s)). Responses for a viewer now present it as that viewer's file-ticket URL, like message files; the stored
 * value is unchanged, so the open check (an active member of the conversation whose avatar_url is that path) is the
 * same one as before.
 */
const BASE =
  'http://127.0.0.1:3212/chat/api/v1/attachments/f/dGlja2V0.abc123.0123456789abcdefghijkl';
const PATH = '/images/8f2c1a9e7d.png';

describe('B2 presentAvatarUrl', () => {
  it('a stored /images path -> viewer base + path (the path part is what the open check compares)', () => {
    const url = presentAvatarUrl(PATH, BASE)!;
    expect(url).toBe(BASE + PATH);
    expect(url.endsWith(PATH)).toBe(true);
  });

  it('anything else is returned as stored: null, http(s) links, other folders, traversal, no base', () => {
    expect(presentAvatarUrl(null, BASE)).toBeNull();
    expect(presentAvatarUrl('https://cdn.example/a.png', BASE)).toBe(
      'https://cdn.example/a.png',
    );
    expect(presentAvatarUrl('/files/a.pdf', BASE)).toBe('/files/a.pdf');
    expect(presentAvatarUrl('/images/../secret', BASE)).toBe(
      '/images/../secret',
    );
    expect(presentAvatarUrl('/images/a/b.png', BASE)).toBe('/images/a/b.png');
    expect(presentAvatarUrl('/images/.hidden', BASE)).toBe('/images/.hidden');
    expect(presentAvatarUrl(PATH, '')).toBe(PATH);
    expect(presentAvatarUrl(PATH, undefined)).toBe(PATH);
  });
});

const conv = (avatar_url: string | null) => ({
  id: 7,
  hash: 'g1',
  type: 'group' as any,
  name: 'G',
  description: null,
  avatar_url,
  created_at: new Date(0),
  updated_at: new Date(0),
});

describe('B2 DTOs', () => {
  it('list item: avatar_url presented with the viewer base', () => {
    const d = new ConversationListItemDto(
      {
        ...conv(PATH),
        sender_id: null,
        last_message: null,
        is_muted: false,
        is_archived: false,
        is_pinned: false,
        unread_count: 0,
      },
      BASE,
    );
    expect(d.avatar_url).toBe(BASE + PATH);
  });

  it('group response: presented with a base, stored value without one (socket broadcasts)', () => {
    expect(
      new GroupConversationResponseDto({ ...conv(PATH), members: [] }, BASE)
        .avatar_url,
    ).toBe(BASE + PATH);
    expect(
      new GroupConversationResponseDto({ ...conv(PATH), members: [] })
        .avatar_url,
    ).toBe(PATH);
  });
});

function harness() {
  const stored: { avatar_url: string | null } = { avatar_url: null };
  const full = () => ({
    ...conv(stored.avatar_url),
    created_by: 'a',
    members: [
      { id: 1, user_id: 'a', role: 'owner', left_at: null, user: { id: 'a' } },
      { id: 2, user_id: 'b', role: 'member', left_at: null, user: { id: 'b' } },
    ],
  });
  const tx: any = {
    conversations: {
      create: jest.fn(async ({ data }: any) => {
        stored.avatar_url = data.avatar_url ?? null;
        return { id: 7 };
      }),
      findUniqueOrThrow: jest.fn(async () => full()),
      update: jest.fn(async ({ data }: any) => {
        if (data.avatar_url !== undefined) stored.avatar_url = data.avatar_url;
        return full();
      }),
    },
    conversation_members: { createMany: jest.fn(async () => ({ count: 2 })) },
    group_admin_logs: { create: jest.fn(async () => ({})) },
  };
  tx.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(tx),
  );
  const events = {
    safeBroadcast: jest.fn((fn: () => void) => fn()),
    notifyUsers: jest.fn(),
    broadcastToConversation: jest.fn(),
  };
  const settings = {
    getFileBaseUrl: jest.fn(async (viewer: string) => `${BASE}-${viewer}`),
  };
  const svc = new ConversationsService(
    tx,
    settings as any,
    events as any,
    {} as any,
  );
  (svc as any).assertAcceptedContacts = jest.fn(async () => undefined);
  (svc as any).assertUsersExist = jest.fn(async () => undefined);
  (svc as any).assertMembership = jest.fn(async () => full());
  (svc as any).assertGroupType = jest.fn();
  (svc as any).assertGroupRight = jest.fn();
  return { svc, tx, stored, events, settings };
}

describe('B2 the app way: upload path in, ticket URL out, stored value unchanged', () => {
  it('create group with avatar_url = upload path: the creator gets its own ticket URL; the broadcast keeps the path', async () => {
    const h = harness();
    const r = await h.svc.createGroupConversation('a', {
      name: 'G',
      member_user_ids: ['b'],
      avatar_url: PATH,
    });
    expect(h.stored.avatar_url).toBe(PATH);
    expect(h.settings.getFileBaseUrl).toHaveBeenCalledWith('a');
    expect(r.avatar_url).toBe(`${BASE}-a${PATH}`);
    const sent = h.events.notifyUsers.mock.calls[0][2];
    expect(sent.avatar_url).toBe(PATH); // no creator ticket handed to other members
  });

  it('PATCH avatar_url = upload path: stored as sent, answer presented for the caller, broadcast keeps the path', async () => {
    const h = harness();
    const r = await h.svc.updateGroupInfo('a', 'g1', {
      avatar_url: PATH,
    });
    expect(h.stored.avatar_url).toBe(PATH);
    expect(r.avatar_url).toBe(`${BASE}-a${PATH}`);
    expect(h.events.broadcastToConversation.mock.calls[0][3].avatar_url).toBe(
      PATH,
    );
  });
});
