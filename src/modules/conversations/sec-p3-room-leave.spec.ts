/* eslint-disable @typescript-eslint/require-await */
import { ConversationsService } from './conversations.service';
import {
  ChatEventsService,
  conversationRoom,
  userRoom,
} from '../../common/services/chat-events/chat-events.service';

const conv = {
  id: 7,
  hash: 'c',
  type: 'group',
  members: [
    { id: 1, user_id: 'owner', left_at: null, role: 'owner' },
    { id: 2, user_id: 'bob', left_at: null, role: 'member' },
    { id: 3, user_id: 'amy', left_at: null, role: 'member' },
  ],
};

function make() {
  const order: string[] = [];
  const events = {
    leaveConversationRoom: jest.fn((h: string, u: string) =>
      order.push(`leave ${h} ${u}`),
    ),
    broadcastToConversation: jest.fn((h: string, _ids: string[], e: string) =>
      order.push(`emit ${e}`),
    ),
    safeBroadcast: (fn: () => void) => fn(),
  };
  const tx = { conversation_members: { update: jest.fn(async () => ({})) } };
  const svc = new ConversationsService(
    {
      $transaction: jest.fn(async (f: (t: typeof tx) => unknown) => f(tx)),
    } as never,
    {} as never,
    events as never,
    {} as never,
  );
  jest.spyOn(svc, 'assertMembership').mockResolvedValue(conv as never);
  return { svc, events, order, tx };
}

describe('sec P3 #2 a member who leaves or is removed leaves the socket room', () => {
  it('removed by the owner: the removed user’s sockets leave the room, before member:removed', async () => {
    const t = make();
    await t.svc.removeGroupMember('owner', 'c', 'bob');
    expect(t.events.leaveConversationRoom).toHaveBeenCalledWith('c', 'bob');
    expect(t.order[0]).toBe('leave c bob');
    expect(t.order).toContain('emit member:removed');
  });

  it('leaving yourself: the same', async () => {
    const t = make();
    await t.svc.removeGroupMember('amy', 'c', 'amy');
    expect(t.events.leaveConversationRoom).toHaveBeenCalledWith('c', 'amy');
  });

  it('a refused removal (not admin) leaves nobody', async () => {
    const t = make();
    await expect(t.svc.removeGroupMember('amy', 'c', 'bob')).rejects.toThrow();
    expect(t.events.leaveConversationRoom).not.toHaveBeenCalled();
  });

  it('ChatEventsService.leaveConversationRoom: every socket of the user room leaves the conversation room', () => {
    const socketsLeave = jest.fn();
    const inFn = jest.fn(() => ({ socketsLeave }));
    const svc = new ChatEventsService();
    svc.setServer({ in: inFn } as never);
    svc.leaveConversationRoom('c', 'bob');
    expect(inFn).toHaveBeenCalledWith(userRoom('bob'));
    expect(socketsLeave).toHaveBeenCalledWith(conversationRoom('c'));
  });

  it('no socket server yet: a no-op', () => {
    expect(() =>
      new ChatEventsService().leaveConversationRoom('c', 'bob'),
    ).not.toThrow();
  });
});
