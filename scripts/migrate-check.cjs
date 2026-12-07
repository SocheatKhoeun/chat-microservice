/**
 * scripts/migrate.cjs on real, throwaway databases (chat-migrations-empty-db). Never on a shared server: it only takes
 * 127.0.0.1:33401-33499 (devstack/mini2-scratch-mysql.sh) and makes and drops its own databases there.
 *   OFFICER_DB_TEST_URL=mysql://root:…@127.0.0.1:334xx/x node scripts/migrate-check.cjs [schema.txt]
 *   DATABASE_URL=… node scripts/migrate-check.cjs --schema > schema.txt    (reads only: a schema to compare with)
 */
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mariadb = require('mariadb');
const { readFiles, sha, withCollation } = require('./migrate.cjs');

const ROOT = path.join(__dirname, '..');
const FILES = readFiles(path.join(ROOT, 'prisma', 'migrations'));
const UNI = 'utf8mb4_unicode_ci';
const GEN = 'utf8mb4_general_ci';
/** the last migration before ours: the state of a database that the original team made */
const OLD = '20261110000000_add_group_topics';

const connect = (u, database) =>
  mariadb.createConnection({
    host: u.hostname,
    port: Number(u.port),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
    allowPublicKeyRetrieval: true,
  });

async function schema(db) {
  const q = async (kind, sql) =>
    (await db.query(sql)).map(
      (r) => `${kind} ${Object.values(r).map(String).join(' | ')}`,
    );
  const own =
    "TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '_prisma_migrations'";
  return [
    ...(await q(
      'table',
      `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE ${own}`,
    )),
    ...(await q(
      'column',
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLLATION_NAME FROM information_schema.COLUMNS WHERE ${own}`,
    )),
    ...(await q(
      'index',
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) FROM information_schema.STATISTICS WHERE ${own} GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE`,
    )),
    ...(await q(
      'fk',
      `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
    )),
  ].sort();
}

let bad = 0;
const ok = (cond, name, detail = '') => {
  if (!cond) bad++;
  console.log(
    `${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`,
  );
};
const diff = (a, b) => [
  ...a.filter((x) => !b.includes(x)).map((x) => `- ${x}`),
  ...b.filter((x) => !a.includes(x)).map((x) => `+ ${x}`),
];
const same = (a, b, name) => {
  const d = diff(a, b);
  ok(
    !d.length,
    name,
    d.length ? `${d.length} differences` : `${a.length} lines`,
  );
  d.slice(0, 20).forEach((x) => console.log(`     ${x}`));
};

async function main() {
  if (process.argv[2] === '--schema') {
    const u = new URL(process.env.DATABASE_URL);
    const db = await connect(u, u.pathname.slice(1));
    console.log((await schema(db)).join('\n'));
    return db.end();
  }
  const root = new URL(process.env.OFFICER_DB_TEST_URL ?? 'none:');
  if (root.hostname !== '127.0.0.1' || !/^334\d\d$/.test(root.port))
    throw new Error('only a throwaway MySQL on 127.0.0.1:334xx');

  const admin = await connect(root);
  const made = [];
  const fresh = async (name) => {
    const database = `chat_migrate_check_${name}`;
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(
      `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE ${UNI}`,
    );
    made.push(database);
    const url = new URL(root.href);
    url.pathname = `/${database}`;
    return { url: url.href, db: await connect(root, database) };
  };
  const node = (url, args) => {
    const r = spawnSync(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: 'utf8',
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const migrate = (url, ...args) =>
    node(url, [path.join(__dirname, 'migrate.cjs'), ...args]);
  /** plain `prisma migrate deploy` with these files, as the repo's config or devstack's copy does it */
  const plain = (url, files) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-migrate-check-'));
    for (const f of files) {
      fs.mkdirSync(path.join(tmp, 'm', f.name), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'm', f.name, 'migration.sql'), f.sql);
    }
    fs.copyFileSync(
      path.join(ROOT, 'prisma/migrations/migration_lock.toml'),
      path.join(tmp, 'm/migration_lock.toml'),
    );
    const config = path.join(tmp, 'prisma.config.mjs');
    fs.writeFileSync(
      config,
      `export default { schema: ${JSON.stringify(path.join(ROOT, 'prisma/schema.prisma'))}, migrations: { path: ${JSON.stringify(path.join(tmp, 'm'))} }, datasource: { url: process.env.DATABASE_URL } };`,
    );
    const r = node(url, [
      require.resolve('prisma/build/index.js'),
      'migrate',
      'deploy',
      '--config',
      config,
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
    return r;
  };
  const history = async (db) =>
    (await db.query('SELECT * FROM _prisma_migrations ORDER BY id')).map((r) =>
      JSON.stringify(r),
    );
  const last = (r) => r.out.trim().split('\n').slice(-1)[0].slice(0, 160);

  try {
    console.log('1. an empty database');
    const control = await fresh('control');
    const c = plain(control.url, FILES);
    ok(
      c.code !== 0 && /3780|incompatible/.test(c.out),
      'without the script it stops (3780)',
      `exit ${c.code}`,
    );
    const empty = await fresh('empty');
    const dry = migrate(empty.url, '--dry-run');
    ok(
      dry.code === 0 && dry.out.includes(`${FILES.length} to apply`),
      'the dry run lists them all',
      dry.out.split('\n')[0],
    );
    ok(
      !(await empty.db.query('SHOW TABLES')).length,
      'the dry run made no table',
    );
    const run = migrate(empty.url);
    ok(run.code === 0, 'the script applies them', last(run));
    const built = await schema(empty.db);
    if (process.argv[2])
      same(
        fs
          .readFileSync(process.argv[2], 'utf8')
          .trim()
          .split('\n')
          .filter((l) => /^(table|column|index|fk) /.test(l)),
        built,
        'the schema is the one in the given file',
      );
    const again = migrate(empty.url);
    ok(
      again.code === 0 && again.out.includes(' 0 to apply'),
      'a second run applies nothing',
    );

    console.log(
      "2. a database as localhost has it (devstack's copy, one collation)",
    );
    const local = await fresh('local');
    const l = plain(
      local.url,
      FILES.map((f) => ({ ...f, sql: withCollation(f.sql, UNI) })),
    );
    ok(l.code === 0, 'made', last(l));
    const before = [await schema(local.db), await history(local.db)];
    const r2 = migrate(local.url);
    ok(
      r2.code === 0 && r2.out.includes(' 0 to apply'),
      'nothing to apply',
      r2.out.split('\n')[0],
    );
    same(before[0], await schema(local.db), 'the schema did not change');
    same(
      before[1],
      await history(local.db),
      'the migration history did not change',
    );

    console.log('3. a general_ci database with only the old migrations');
    const old = FILES.filter((f) => f.name <= OLD);
    const general = async (name) => {
      const g = await fresh(name);
      const m = plain(
        g.url,
        old.map((f) => ({ ...f, sql: withCollation(f.sql, GEN) })),
      );
      if (m.code) throw new Error(`set-up: ${last(m)}`);
      // the original database recorded the files as they are in the repo
      for (const f of old)
        await g.db.query(
          'UPDATE _prisma_migrations SET checksum = ? WHERE migration_name = ?',
          [sha(f.sql), f.name],
        );
      return g;
    };
    const gc = await general('general_control');
    const c3 = plain(gc.url, FILES);
    ok(
      c3.code !== 0 && /3780|incompatible/.test(c3.out),
      'without the script the newer ones stop (3780)',
      `exit ${c3.code}`,
    );
    const g = await general('general');
    const h = await history(g.db);
    const r3 = migrate(g.url);
    ok(
      r3.code === 0 && r3.out.includes(`${FILES.length - old.length} to apply`),
      'the newer ones go in',
      last(r3),
    );
    const after = await history(g.db);
    ok(
      h.every((x) => after.includes(x)) && after.length === FILES.length,
      'the old history rows did not change',
      `${after.length} rows`,
    );
    same(
      built.map((x) => x.replaceAll(UNI, GEN)),
      (await schema(g.db)).map((x) => x.replaceAll(UNI, GEN)),
      'the same schema, collations aside',
    );
    const mixed = (await schema(g.db)).filter((x) => x.includes(UNI));
    ok(
      !mixed.length,
      'no unicode_ci column or table',
      mixed.slice(0, 3).join(' ; '),
    );

    console.log('4. an applied file that matches no variant');
    await g.db.query(
      "UPDATE _prisma_migrations SET checksum = REPEAT('0', 64) WHERE migration_name = '0_init'",
    );
    const h4 = await history(g.db);
    const r4 = migrate(g.url);
    ok(
      r4.code === 1 && /0_init: the database ran another version/.test(r4.out),
      'the script stops and says why',
      last(r4),
    );
    same(h4, await history(g.db), 'nothing was written');
    for (const x of [control, empty, local, gc, g]) await x.db.end();
  } finally {
    for (const database of made)
      await admin.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {});
    await admin.end();
  }
  console.log(bad ? `RESULT ${bad} FAIL` : 'RESULT all PASS');
  process.exitCode = bad ? 1 : 0;
}

main().catch((e) => {
  console.error(`migrate-check: ${e?.sqlMessage ?? e?.message ?? e}`);
  process.exit(1);
});
