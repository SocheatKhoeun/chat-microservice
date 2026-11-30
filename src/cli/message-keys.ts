/* eslint-disable no-console */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { PrismaService } from '../core/services/prisma/prisma.service';
import {
  KEY_ID_RE,
  KeyringError,
  type KeyMeta,
  type MessageKeyring,
  activeKeyAgeDays,
  rotateDays,
  loadKeyringFile,
  messageKeyId,
  parseKeyring,
  unwrapMessageKey,
  wrapMessageKey,
} from '../common/utils/message-keyring';

/**
 * P1c message key tool (run on the chat host as the chat user; key values never printed):
 *   init   --id <keyId>              new keyring file with one random key (refuses to overwrite)
 *   add    --id <keyId> [--activate] add a random key; --activate makes new messages use it (restart chat)
 *   status                           rows per key id (legacy = unwrapped) in the chat database
 *   rewrap [--apply] [--batch N]     re-wrap every message key that is not on the active key (dry run by default);
 *                                    only message_key changes, never the ciphertext; one row at a time, guarded
 *   retire --id <keyId>              mark a key that is not active as retired: decrypt-only, kept in the keyring
 *                                    (the tool never deletes a key; CEO 2026-11-30)
 * The keyring path is CHAT_MESSAGE_KEYS_FILE.
 */
type Args = {
  cmd: string;
  id?: string;
  activate: boolean;
  apply: boolean;
  batch: number;
};

export function parseArgs(argv: string[]): Args {
  const a: Args = {
    cmd: argv[0] ?? '',
    activate: false,
    apply: false,
    batch: 500,
  };
  for (let i = 1; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--id') a.id = argv[++i];
    else if (v === '--activate') a.activate = true;
    else if (v === '--apply') a.apply = true;
    else if (v === '--batch') a.batch = Number(argv[++i]);
    else throw new KeyringError(`unknown argument ${v.slice(0, 20)}`);
  }
  if (!['init', 'add', 'status', 'rewrap', 'retire'].includes(a.cmd))
    throw new KeyringError('command: init | add | status | rewrap | retire');
  if (['init', 'add', 'retire'].includes(a.cmd) && !KEY_ID_RE.test(a.id ?? ''))
    throw new KeyringError('--id must be 1-16 of a-z 0-9');
  if (!Number.isInteger(a.batch) || a.batch < 1 || a.batch > 5000)
    throw new KeyringError('--batch must be 1..5000');
  return a;
}

function keyringPath(): string {
  const p = (process.env.CHAT_MESSAGE_KEYS_FILE ?? '').trim();
  if (!p) throw new KeyringError('CHAT_MESSAGE_KEYS_FILE is not set');
  return p;
}

export function serializeKeyring(kr: MessageKeyring): string {
  const keys: Record<string, string> = {};
  const meta: Record<string, KeyMeta> = {};
  for (const [id, k] of kr.keys) {
    keys[id] = k.toString('base64');
    const m = kr.meta?.get(id);
    if (m && (m.created || m.retired)) meta[id] = { ...m };
  }
  return JSON.stringify({ active: kr.activeId, keys, meta }, null, 2) + '\n';
}

/** Writes 0600 through a temp file + rename, so a crash never leaves half a keyring. */
export function writeKeyring(path: string, kr: MessageKeyring): void {
  parseKeyring(serializeKeyring(kr));
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, serializeKeyring(kr));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function addKey(
  kr: MessageKeyring,
  id: string,
  activate: boolean,
  now = new Date(),
): MessageKeyring {
  if (kr.keys.has(id)) throw new KeyringError(`key ${id} already exists`);
  const keys = new Map(kr.keys);
  keys.set(id, randomBytes(32));
  const meta = new Map(kr.meta ?? []);
  meta.set(id, { created: now.toISOString() });
  return { activeId: activate ? id : kr.activeId, keys, meta };
}

/** Marks a key retired (decrypt-only). It stays in the keyring; rows that still use it keep reading. */
export function retireKey(
  kr: MessageKeyring,
  id: string,
  now = new Date(),
): MessageKeyring {
  if (!kr.keys.has(id))
    throw new KeyringError(`key ${id} is not in the keyring`);
  if (kr.activeId === id)
    throw new KeyringError(
      `key ${id} is active: add and activate a new key first`,
    );
  const meta = new Map(kr.meta ?? []);
  const m = meta.get(id) ?? {};
  if (m.retired) throw new KeyringError(`key ${id} is already retired`);
  meta.set(id, { ...m, retired: now.toISOString() });
  return { activeId: kr.activeId, keys: kr.keys, meta };
}

async function counts(db: PrismaService): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  let last = 0;
  for (;;) {
    const rows = await db.messages.findMany({
      where: { id: { gt: last }, message_key: { not: null } },
      select: { id: true, message_key: true },
      orderBy: { id: 'asc' },
      take: 5000,
    });
    if (!rows.length) return out;
    for (const r of rows) {
      const k = messageKeyId(r.message_key!) ?? 'legacy';
      out[k] = (out[k] ?? 0) + 1;
    }
    last = rows[rows.length - 1].id;
  }
}

export async function rewrap(
  db: Pick<PrismaService, 'messages'>,
  kr: MessageKeyring,
  apply: boolean,
  batch: number,
): Promise<{
  seen: number;
  moved: number;
  unreadable: number;
  changedMeanwhile: number;
}> {
  const prefix = `k1.${kr.activeId}.`;
  const r = { seen: 0, moved: 0, unreadable: 0, changedMeanwhile: 0 };
  let last = 0;
  for (;;) {
    const rows = await db.messages.findMany({
      where: {
        id: { gt: last },
        message_key: { not: null },
        NOT: { message_key: { startsWith: prefix } },
      },
      select: { id: true, message_key: true },
      orderBy: { id: 'asc' },
      take: batch,
    });
    if (!rows.length) return r;
    for (const row of rows) {
      r.seen++;
      let dek: Buffer;
      try {
        dek = unwrapMessageKey(row.message_key!, kr);
      } catch {
        r.unreadable++;
        continue;
      }
      if (!apply) {
        r.moved++;
        continue;
      }
      const done = await db.messages.updateMany({
        where: { id: row.id, message_key: row.message_key },
        data: { message_key: wrapMessageKey(dek, kr) },
      });
      if (done.count === 1) r.moved++;
      else r.changedMeanwhile++;
    }
    last = rows[rows.length - 1].id;
  }
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const path = keyringPath();
  if (a.cmd === 'init') {
    if (existsSync(path)) throw new KeyringError('keyring file already exists');
    writeKeyring(path, {
      activeId: a.id!,
      keys: new Map([[a.id!, randomBytes(32)]]),
      meta: new Map([[a.id!, { created: new Date().toISOString() }]]),
    });
    console.log(
      `keyring created with active key ${a.id} (0600). Back it up now: see the P1c escrow plan.`,
    );
    return;
  }
  const kr = loadKeyringFile(path);
  if (a.cmd === 'add') {
    const next = addKey(kr, a.id!, a.activate);
    writeKeyring(path, next);
    console.log(
      `key ${a.id} added${a.activate ? ' and active (restart chat, then rewrap)' : ''}. Back up the keyring again.`,
    );
    return;
  }
  const db = new PrismaService();
  await db.$connect();
  try {
    if (a.cmd === 'status') {
      console.log(
        JSON.stringify({
          active: kr.activeId,
          keyIds: [...kr.keys.keys()],
          retired: [...(kr.meta ?? new Map<string, KeyMeta>())]
            .filter(([, m]) => m.retired)
            .map(([id]) => id),
          activeAgeDays: activeKeyAgeDays(kr),
          rotationDue: (activeKeyAgeDays(kr) ?? 0) >= rotateDays(),
          rows: await counts(db),
        }),
      );
    } else if (a.cmd === 'rewrap') {
      const r = await rewrap(db, kr, a.apply, a.batch);
      console.log(
        JSON.stringify({ apply: a.apply, active: kr.activeId, ...r }),
      );
    } else if (a.cmd === 'retire') {
      const used = (await counts(db))[a.id!] ?? 0;
      writeKeyring(path, retireKey(kr, a.id!));
      console.log(
        `key ${a.id} retired (decrypt-only, ${used} rows still use it; run rewrap --apply to move them). Back up the keyring again.`,
      );
    }
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module)
  main().catch((e) => {
    console.error(
      e instanceof KeyringError ? e.message : 'message-keys failed',
    );
    process.exit(1);
  });
