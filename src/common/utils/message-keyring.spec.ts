import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addKey,
  parseArgs,
  retireKey,
  rewrap,
  serializeKeyring,
  writeKeyring,
} from '../../cli/message-keys';
import {
  decryptMessageContent,
  encryptMessageContent,
} from './message-crypto.util';
import {
  type MessageKeyring,
  activeKeyAgeDays,
  checkMessageKeyringAtBoot,
  loadKeyringFile,
  messageKeyId,
  parseKeyring,
  rotateDays,
  setMessageKeyringForTest,
  unwrapMessageKey,
  wrapMessageKey,
} from './message-keyring';

// P1c (CEO decision 2): message keys wrapped by an off-DB keyring, key id per message, rotation without re-encrypting.

const k = () => randomBytes(32);
const ring = (active: string, ...ids: string[]): MessageKeyring => ({
  activeId: active,
  keys: new Map([active, ...ids].map((id) => [id, k()])),
});
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mk-'));
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});
afterEach(() => setMessageKeyringForTest(undefined));

describe('parseKeyring', () => {
  const good = { active: 'k1', keys: { k1: k().toString('base64') } };
  it('accepts a valid keyring', () => {
    expect(parseKeyring(JSON.stringify(good)).activeId).toBe('k1');
  });
  it.each([
    ['not json', '{'],
    ['no keys', '{"active":"k1"}'],
    ['active not in keys', JSON.stringify({ ...good, active: 'k9' })],
    [
      'bad id',
      JSON.stringify({ active: 'K-1', keys: { 'K-1': good.keys.k1 } }),
    ],
    [
      'short key',
      JSON.stringify({
        active: 'k1',
        keys: { k1: k().subarray(0, 16).toString('base64') },
      }),
    ],
    [
      'not base64',
      JSON.stringify({ active: 'k1', keys: { k1: '!'.repeat(44) } }),
    ],
  ])('refuses %s, without the key in the message', (_n, raw) => {
    let msg = '';
    try {
      parseKeyring(raw);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toBe('');
    expect(msg).not.toContain(good.keys.k1);
  });
});

describe('loadKeyringFile', () => {
  const write = (name: string, mode: number) => {
    const p = join(dir, name);
    writeFileSync(p, serializeKeyring(ring('k1')));
    chmodSync(p, mode);
    return p;
  };
  it('0600 and 0400 load; group or other access is refused', () => {
    expect(loadKeyringFile(write('a.json', 0o600)).activeId).toBe('k1');
    expect(loadKeyringFile(write('b.json', 0o400)).activeId).toBe('k1');
    expect(() => loadKeyringFile(write('c.json', 0o640))).toThrow(/0600/);
    expect(() => loadKeyringFile(write('d.json', 0o604))).toThrow(/0600/);
  });
  it('refuses a relative path, a missing file and a directory', () => {
    expect(() => loadKeyringFile('keys.json')).toThrow(/absolute/);
    expect(() => loadKeyringFile(join(dir, 'none.json'))).toThrow(/not found/);
    expect(() => loadKeyringFile(dir)).toThrow(/regular file/);
  });
});

describe('wrap / unwrap', () => {
  it('round-trips and names the key id; a legacy value still opens', () => {
    const kr = ring('k2026a', 'k2025a');
    const dek = k();
    const w = wrapMessageKey(dek, kr);
    expect(w).toMatch(/^k1\.k2026a\.[A-Za-z0-9+/]{80}$/);
    expect(w.length).toBeLessThanOrEqual(255);
    expect(messageKeyId(w)).toBe('k2026a');
    expect(unwrapMessageKey(w, kr).equals(dek)).toBe(true);
    expect(unwrapMessageKey(dek.toString('base64'), null).equals(dek)).toBe(
      true,
    );
    expect(messageKeyId(dek.toString('base64'))).toBeNull();
  });
  it('fails on a missing key id, a relabelled key id, a tampered byte and no keyring', () => {
    const kr = ring('ka', 'kb');
    const w = wrapMessageKey(k(), kr);
    expect(() => unwrapMessageKey(w, ring('kc'))).toThrow(/not in the keyring/);
    expect(() => unwrapMessageKey(w.replace('k1.ka.', 'k1.kb.'), kr)).toThrow();
    const raw = Buffer.from(w.split('.')[2], 'base64');
    raw[40] ^= 1;
    expect(() =>
      unwrapMessageKey(`k1.ka.${raw.toString('base64')}`, kr),
    ).toThrow();
    expect(() => unwrapMessageKey(w, null)).toThrow();
    expect(() => unwrapMessageKey('short', null)).toThrow(/malformed/);
  });
});

describe('encryptMessageContent / decryptMessageContent', () => {
  it('with a keyring: the stored key is wrapped and the DB row alone does not open it', () => {
    const kr = ring('k1');
    setMessageKeyringForTest(kr);
    const m = encryptMessageContent('សួស្តី hello');
    expect(m.message_key).toMatch(/^k1\.k1\./);
    expect(decryptMessageContent(m)).toBe('សួស្តី hello');
    setMessageKeyringForTest(null);
    expect(decryptMessageContent(m)).toBeNull();
  });
  it('legacy rows still read with a keyring; without one new keys stay legacy', () => {
    setMessageKeyringForTest(null);
    const old = encryptMessageContent('old');
    expect(messageKeyId(old.message_key!)).toBeNull();
    setMessageKeyringForTest(ring('k1'));
    expect(decryptMessageContent(old)).toBe('old');
  });
  it('an unknown key id hides that text (null), logged by key id only', () => {
    setMessageKeyringForTest(ring('ka'));
    const m = encryptMessageContent('secret words');
    setMessageKeyringForTest(ring('kz'));
    const err = jest.spyOn(Logger.prototype, 'error');
    expect(decryptMessageContent(m)).toBeNull();
    const logged = JSON.stringify(err.mock.calls);
    expect(logged).toContain('ka');
    expect(logged).not.toContain('secret words');
  });
});

describe('checkMessageKeyringAtBoot', () => {
  it('legacy without a file; REQUIRED=on refuses; a bad file refuses', () => {
    expect(checkMessageKeyringAtBoot({}).mode).toBe('legacy');
    setMessageKeyringForTest(undefined);
    expect(() =>
      checkMessageKeyringAtBoot({ CHAT_MESSAGE_KEYS_REQUIRED: 'on' }),
    ).toThrow(/REQUIRED/);
    setMessageKeyringForTest(undefined);
    const p = join(dir, 'open.json');
    writeFileSync(p, serializeKeyring(ring('k1')));
    chmodSync(p, 0o644);
    expect(() =>
      checkMessageKeyringAtBoot({ CHAT_MESSAGE_KEYS_FILE: p }),
    ).toThrow(/0600/);
    setMessageKeyringForTest(undefined);
    chmodSync(p, 0o600);
    expect(checkMessageKeyringAtBoot({ CHAT_MESSAGE_KEYS_FILE: p })).toEqual({
      mode: 'wrapped',
      activeId: 'k1',
      keyIds: ['k1'],
      rotationDue: false,
    });
  });
});

describe('message-keys tool', () => {
  it('parseArgs bounds', () => {
    expect(parseArgs(['rewrap', '--apply', '--batch', '100'])).toMatchObject({
      apply: true,
      batch: 100,
    });
    expect(() => parseArgs(['drop'])).toThrow();
    expect(() => parseArgs(['add', '--id', 'BAD!'])).toThrow();
    expect(() => parseArgs(['rewrap', '--batch', '0'])).toThrow();
    expect(() => parseArgs(['status', '--force'])).toThrow();
  });
  it('writeKeyring writes 0600 and the result loads; add/retire rules', () => {
    const p = join(dir, 'w.json');
    const kr = addKey(ring('k1'), 'k2', true);
    expect(kr.activeId).toBe('k2');
    writeKeyring(p, kr);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(loadKeyringFile(p).keys.size).toBe(2);
    expect(() => addKey(kr, 'k1', false)).toThrow(/exists/);
    expect(() => retireKey(kr, 'k2')).toThrow(/active/);
    const r = retireKey(kr, 'k1', new Date('2026-11-30T00:00:00.000Z'));
    expect(r.keys.has('k1')).toBe(true); // decrypt-only, never deleted
    expect(r.meta?.get('k1')?.retired).toBe('2026-11-30T00:00:00.000Z');
    expect(() => retireKey(r, 'k1')).toThrow(/already retired/);
    writeKeyring(join(dir, 'r.json'), r);
    const back = loadKeyringFile(join(dir, 'r.json'));
    expect(back.meta?.get('k1')?.retired).toBe('2026-11-30T00:00:00.000Z');
    expect(back.meta?.get('k2')?.created).toMatch(/^\d{4}-/);
    // a retired key may not be made active again
    const bad = JSON.parse(serializeKeyring(r)) as { active: string };
    bad.active = 'k1';
    expect(() => parseKeyring(JSON.stringify(bad))).toThrow(/retired/);
  });
  it('rotation age: 90 days by default, CHAT_MESSAGE_KEY_ROTATE_DAYS within 7..3650', () => {
    const now = Date.parse('2026-11-30T00:00:00Z');
    const kr = addKey(ring('k1'), 'k2', true, new Date('2026-09-01T00:00:00Z'));
    expect(activeKeyAgeDays(kr, now)).toBe(90);
    expect(activeKeyAgeDays(ring('k1'), now)).toBeNull();
    expect(rotateDays({})).toBe(90);
    expect(rotateDays({ CHAT_MESSAGE_KEY_ROTATE_DAYS: '30' })).toBe(30);
    expect(rotateDays({ CHAT_MESSAGE_KEY_ROTATE_DAYS: '1' })).toBe(90);
    expect(() =>
      parseKeyring(
        JSON.stringify({
          ...JSON.parse(serializeKeyring(kr)),
          meta: { k9: {} },
        }),
      ),
    ).toThrow(/unknown key/);
    expect(() =>
      parseKeyring(
        JSON.stringify({
          ...JSON.parse(serializeKeyring(kr)),
          meta: { k2: { created: 'yesterday' } },
        }),
      ),
    ).toThrow(/ISO/);
  });
  it('rewrap moves legacy and old-key rows to the active key, guarded per row; dry run writes nothing', async () => {
    const old = ring('k1');
    const kr: MessageKeyring = {
      activeId: 'k2',
      keys: new Map([...old.keys, ['k2', k()]]),
    };
    setMessageKeyringForTest(null);
    const a = encryptMessageContent('legacy text');
    setMessageKeyringForTest(old);
    const b = encryptMessageContent('old key text');
    setMessageKeyringForTest(kr);
    const c = encryptMessageContent('active text');
    const rows = [
      { id: 1, ...a },
      { id: 2, ...b },
      { id: 3, ...c },
      { id: 4, message_conent: 'x', message_key: 'k1.gone.' + 'A'.repeat(80) },
      { id: 5, ...encryptMessageContent('raced') },
    ];
    rows[4].message_key = rows[1].message_key; // looks like k1, changes before the update
    type Find = {
      where: {
        id: { gt: number };
        NOT: { message_key: { startsWith: string } };
      };
      take: number;
    };
    type Update = {
      where: { id: number; message_key: string | null };
      data: { message_key: string };
    };
    const db = {
      messages: {
        findMany: jest.fn(({ where, take }: Find) =>
          Promise.resolve(
            rows
              .filter(
                (r) =>
                  r.id > where.id.gt &&
                  r.message_key &&
                  !r.message_key.startsWith(where.NOT.message_key.startsWith),
              )
              .slice(0, take)
              .map((r) => ({ id: r.id, message_key: r.message_key })),
          ),
        ),
        updateMany: jest.fn(({ where, data }: Update) => {
          const r = rows.find((x) => x.id === where.id)!;
          if (r.id === 5) return Promise.resolve({ count: 0 });
          if (r.message_key !== where.message_key)
            return Promise.resolve({ count: 0 });
          r.message_key = data.message_key;
          return Promise.resolve({ count: 1 });
        }),
      },
    };
    const dry = await rewrap(db as any, kr, false, 2);
    expect(dry).toEqual({
      seen: 4,
      moved: 3,
      unreadable: 1,
      changedMeanwhile: 0,
    });
    expect(db.messages.updateMany).not.toHaveBeenCalled();
    const done = await rewrap(db as any, kr, true, 2);
    expect(done).toEqual({
      seen: 4,
      moved: 2,
      unreadable: 1,
      changedMeanwhile: 1,
    });
    expect(messageKeyId(rows[0].message_key!)).toBe('k2');
    expect(messageKeyId(rows[1].message_key!)).toBe('k2');
    expect(decryptMessageContent(rows[0])).toBe('legacy text');
    expect(decryptMessageContent(rows[1])).toBe('old key text');
    expect(rows[0].message_conent).toBe(a.message_conent);
  });
});
