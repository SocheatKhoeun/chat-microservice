#!/usr/bin/env node
/**
 * Applies prisma/migrations to the chat database, also to an empty one (chat-migrations-empty-db).
 *   node scripts/migrate.cjs             apply what is missing
 *   node scripts/migrate.cjs --dry-run   only print what it would apply
 *
 * The files name two collations: 0_init (users) utf8mb4_unicode_ci, five later tables utf8mb4_general_ci. MySQL 8 refuses
 * a foreign key between them. So this script hands `prisma migrate deploy` a temporary copy of the files:
 *  - a migration that this database already has: the variant whose checksum the database recorded (else: stop);
 *  - a new one: with the collation of this database's users.id (an empty database: utf8mb4_unicode_ci).
 * It never changes a file in the repo, and only Prisma writes to the database, _prisma_migrations included.
 */
'use strict';
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KNOWN = ['utf8mb4_unicode_ci', 'utf8mb4_general_ci'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const withCollation = (sql, collation) =>
  sql.replace(/utf8mb4_(?:unicode|general)_ci/g, collation);

/**
 * What to hand to Prisma. files: [{ name, sql }] in order; recorded: the rows of _prisma_migrations; tables: the number
 * of other tables; collation: that of users.id, null without that table. Throws with the reason when it must not go on.
 */
function plan({ files, recorded, tables, collation }) {
  if (!collation && tables)
    throw new Error(
      'the database has tables but no users.id: not a chat database, or a first run that stopped half way',
    );
  if (collation && !recorded.length)
    throw new Error(
      'the database has tables but no migration history: baseline it first (prisma migrate resolve)',
    );
  const target = collation ?? KNOWN[0];
  if (!/^utf8mb4_[a-z0-9_]+$/.test(target))
    throw new Error(`users.id has the collation ${target}, not a utf8mb4 one`);

  const live = recorded.filter((r) => !r.rolled_back_at);
  const failed = live
    .filter((r) => !r.finished_at)
    .map((r) => r.migration_name);
  if (failed.length)
    throw new Error(`a migration did not finish: ${failed.join(', ')}`);

  const done = new Map(live.map((r) => [r.migration_name, r.checksum]));
  const copy = files.map(({ name, sql }) => {
    if (!done.has(name)) {
      const text = withCollation(sql, target);
      return { name, sql: text, apply: true, changed: text !== sql };
    }
    const variants = [
      sql,
      ...[target, ...KNOWN].map((c) => withCollation(sql, c)),
    ];
    const text = variants.find((v) => sha(v) === done.get(name));
    if (text === undefined)
      throw new Error(
        `${name}: the database ran another version of this file (checksum ${done.get(name).slice(0, 12)})`,
      );
    return { name, sql: text, apply: false, changed: text !== sql };
  });
  const names = new Set(files.map((f) => f.name));
  return {
    target,
    copy,
    unknown: [...done.keys()].filter((name) => !names.has(name)),
  };
}

function readFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .map((name) => ({
      name,
      sql: fs.readFileSync(path.join(dir, name, 'migration.sql'), 'utf8'),
    }));
}

async function readDatabase(databaseUrl) {
  const url = new URL(databaseUrl);
  const db = await require('mariadb').createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    allowPublicKeyRetrieval: true,
  });
  try {
    const names = (
      await db.query(
        "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'",
      )
    ).map((r) => r.name);
    const [id] = await db.query(
      "SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'id'",
    );
    const recorded = names.includes('_prisma_migrations')
      ? await db.query(
          'SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY started_at',
        )
      : [];
    return {
      recorded,
      tables: names.filter((n) => n !== '_prisma_migrations').length,
      collation: id?.collation ?? null,
    };
  } finally {
    await db.end();
  }
}

async function main(argv) {
  const root = path.join(__dirname, '..');
  const unknownArgs = argv.filter((a) => a !== '--dry-run');
  if (unknownArgs.length)
    throw new Error(`unknown option ${unknownArgs[0]} (only --dry-run)`);
  require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

  const dir = path.join(root, 'prisma', 'migrations');
  const p = plan({
    files: readFiles(dir),
    ...(await readDatabase(process.env.DATABASE_URL)),
  });
  const next = p.copy.filter((m) => m.apply);
  console.log(
    `migrate: collation ${p.target}; ${p.copy.length - next.length} applied, ${next.length} to apply`,
  );
  for (const m of next)
    console.log(
      `  ${m.name}${m.changed ? ` (collation set to ${p.target})` : ''}`,
    );
  for (const name of p.unknown)
    console.log(
      `  note: the database also has ${name}, which is not in this version`,
    );
  if (argv.includes('--dry-run')) {
    console.log('migrate: dry run, nothing applied');
    return 0;
  }
  if (!next.length) return 0;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-'));
  try {
    for (const m of p.copy) {
      fs.mkdirSync(path.join(tmp, 'migrations', m.name), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'migrations', m.name, 'migration.sql'),
        m.sql,
      );
    }
    fs.copyFileSync(
      path.join(dir, 'migration_lock.toml'),
      path.join(tmp, 'migrations', 'migration_lock.toml'),
    );
    const config = path.join(tmp, 'prisma.config.mjs');
    fs.writeFileSync(
      config,
      `export default ${JSON.stringify({
        schema: path.join(root, 'prisma', 'schema.prisma'),
        migrations: { path: path.join(tmp, 'migrations') },
      }).slice(0, -1)}, datasource: { url: process.env.DATABASE_URL } };\n`,
    );
    const r = spawnSync(
      process.execPath,
      [
        require.resolve('prisma/build/index.js'),
        'migrate',
        'deploy',
        '--config',
        config,
      ],
      { cwd: root, stdio: 'inherit' },
    );
    if (r.error) throw r.error;
    return r.status ?? 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { plan, withCollation, sha, readFiles };

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(
        `migrate: stopped, nothing applied: ${e?.sqlMessage ?? e?.message ?? e}`,
      );
      process.exit(1);
    },
  );
