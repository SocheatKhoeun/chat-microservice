import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * sec-oms-11d sentinel (source text, whitespace tolerant): the first-contact gate runs before any user
 * lookup or creation, both group paths check contacts before the user lookup, the flag comes from the
 * actor's client row (never a header), and hold:false exists only on the trusted (Basic) route.
 */
const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');
const svc = src('conversations.service.ts');
const between = (s: string, a: string, b: string) => {
  const i = s.indexOf(a);
  const j = s.indexOf(b, i + a.length);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(j).toBeGreaterThan(i);
  return s.slice(i, j);
};

describe('sec-oms-11d sentinel', () => {
  it('startDirectConversation: flag gate before findOrCreateUser', () => {
    const fn = between(
      svc,
      'async startDirectConversation(',
      'private async listRead<T>(',
    );
    const gate = fn.search(
      /await\s+this\.firstContactServerOnly\(\s*currentUserId\s*\)/,
    );
    const has = fn.search(
      /await\s+this\.hasDirectConversation\(\s*currentUserId,\s*dto\.user_id\s*\)/,
    );
    const user = fn.indexOf('this.findOrCreateUser(');
    expect(gate).toBeGreaterThan(0);
    expect(has).toBeGreaterThan(gate);
    expect(user).toBeGreaterThan(has);
    expect(fn).toMatch(/throw\s+this\.firstContactForbidden\(\)/);
  });

  it.each([
    ['async createGroupConversation(', 'async updateGroupInfo(', 'memberIds'],
    ['async addGroupMembers(', 'async removeGroupMember(', 'newIds'],
  ])('%s: accepted contacts before the user lookup', (a, b, ids) => {
    const fn = between(svc, a, b);
    const contacts = fn.search(
      new RegExp(
        `await\\s+this\\.assertAcceptedContacts\\(\\s*currentUserId,\\s*${ids}\\s*\\)`,
      ),
    );
    const lookup = fn.indexOf('this.assertUsersExist(');
    expect(contacts).toBeGreaterThan(0);
    expect(lookup).toBeGreaterThan(contacts);
  });

  it('the flag is read from the client row; contacts need request_by null; one refusal', () => {
    const flag = between(
      svc,
      'private async firstContactServerOnly(',
      'private firstContactForbidden(',
    );
    expect(flag).toMatch(
      /oauth_client:\s*\{\s*select:\s*\{\s*first_contact_server_only:\s*true\s*\}\s*\}/,
    );
    expect(svc).not.toMatch(/headers|x-first-contact/i);
    const contacts = between(
      svc,
      'private async assertAcceptedContacts(',
      'private async findOrCreateUser(',
    );
    expect(contacts).toMatch(/request_by:\s*null/);
    expect(contacts).toMatch(/throw\s+this\.firstContactForbidden\(\)/);
    expect(
      (svc.match(/new\s+ForbiddenException\(\s*'Send a contact request/g) ?? [])
        .length,
    ).toBe(1);
  });

  it('hold:false only on the trusted route; it never lifts a hold', () => {
    const model = src('conversation-requests.model.ts');
    expect(model).toMatch(
      /class OpenConversationRequestDto[\s\S]*hold\?:\s*boolean/,
    );
    expect(src('conversation-requests.controller.ts')).toMatch(
      /@UseGuards\(\s*OauthGuard\s*\)/,
    );
    expect(src('conversations.model.ts')).not.toMatch(/\bhold\b/);
    const open = between(svc, 'async openRequest(', 'async acceptRequest(');
    expect(open).toMatch(/const hold = dto\.hold !== false;/);
    expect(open).toMatch(
      /if\s*\(\s*!hold\s*\)\s*this\.assertNotPendingRequester\(\s*directConversation,\s*sender\.id\s*\)/,
    );
    expect(open).not.toMatch(/request_by:\s*null/);
  });
});
