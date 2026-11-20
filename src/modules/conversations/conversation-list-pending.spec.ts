import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConversationListItemDto } from './conversations.model';

/**
 * chat-request-by-list (sec-oms-11b follow-up): every conversation list item says whether a chat request
 * is pending and who sent it, so the app can leave pending contacts out of group pickers (the 11d flag
 * refuses them). Additive and flag independent; the requester's id is never exposed beyond the two members.
 */
const base = {
  id: 1,
  hash: 'h',
  type: null,
  name: null,
  description: null,
  avatar_url: null,
  created_at: new Date(0),
  updated_at: new Date(0),
  sender_id: 'b',
  last_message: null,
  is_muted: false,
  is_archived: false,
  is_pinned: false,
  unread_count: 0,
};

describe('chat-request-by-list', () => {
  it.each([
    ['nothing pending', null, false, false],
    ['I asked', 'a', true, true],
    ['they asked me', 'b', true, false],
  ])('%s', (_n, request_by, pending, mine) => {
    const dto = new ConversationListItemDto(
      { ...base, request_by, current_user_id: 'a' },
      'https://s3',
    );
    expect(dto.pending).toBe(pending);
    expect(dto.requested_by_me).toBe(mine);
    expect(dto).not.toHaveProperty('request_by');
  });

  it('old callers without the fields: not pending', () => {
    const dto = new ConversationListItemDto(base, 'https://s3');
    expect(dto.pending).toBe(false);
    expect(dto.requested_by_me).toBe(false);
  });

  it('the one list builder passes request_by and the viewer (every list endpoint uses it)', () => {
    const svc = readFileSync(
      join(__dirname, 'conversations.service.ts'),
      'utf8',
    );
    expect(svc.match(/new ConversationListItemDto\(/g)).toHaveLength(1);
    expect(svc).toMatch(
      /request_by:\s*conversation\.request_by,\s*current_user_id:\s*currentUserId,/,
    );
  });
});
