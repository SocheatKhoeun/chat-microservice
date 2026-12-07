/**
 * chat-list-slow: how long GET /api/v1/conversations takes when 1, 6 or 20 calls come at the same moment, on a
 * throwaway database with synthetic rows (devstack/mini2-scratch-mysql.sh). It starts the built app (dist) itself.
 *   OFFICER_DB_TEST_URL=mysql://root:…@127.0.0.1:334xx/prisma_shadow_… node scripts/bench-list.cjs
 * BENCH_DIST: one or more built dist folders, comma separated (default dist): all are measured in turn, round by
 * round, on the same rows, so a busy machine touches them alike. It also counts torn lists: a last message and an
 * unread number that do not belong together, while another user writes. First it checks that all builds give every
 * user the same lists (open, archived, small pages with a cursor, unread, a folder).
 * Refuses any other host or database name. Never run it against a shared server.
 */
const { spawn, execFileSync } = require('node:child_process');
const { randomBytes, createCipheriv } = require('node:crypto');
const { loadavg } = require('node:os');
const mariadb = require('mariadb');
const jwt = require('jsonwebtoken');

const url = new URL(process.env.OFFICER_DB_TEST_URL ?? 'none:');
const DB = url.pathname.slice(1);
if (
  url.hostname !== '127.0.0.1' ||
  !/^334\d\d$/.test(url.port) ||
  !/^prisma_shadow_\w+_scratch$/.test(DB)
)
  throw new Error(
    'scratch database only (127.0.0.1:334xx, prisma_shadow_*_scratch)',
  );
const PORT = 34000 + Math.floor(Math.random() * 900);
const SECRET = randomBytes(32).toString('hex');
const USERS = 20;
const CONVERSATIONS = 120;
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5);
const DISTS = (process.env.BENCH_DIST ?? 'dist').split(',');
const env = {
  ...process.env,
  DATABASE_URL: url.href,
  PORT: String(PORT),
  CHAT_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
  NODE_ENV: 'production',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (i) => `bench-user-${String(i).padStart(4, '0')}`;
const sec = (t) =>
  t
    .trim()
    .split(':')
    .reduce((a, x) => a * 60 + Number(x), 0);

function sealed(text) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text), c.final()]);
  return [
    Buffer.concat([iv, c.getAuthTag(), body]).toString('base64'),
    key.toString('base64'),
  ];
}

/** 20 users, each in about 40 of 120 groups (a third archived), 30 messages a group (two with 500), a few unread. */
async function seed(db) {
  const now = new Date();
  await db.query(
    'INSERT INTO oauth_client_grant_types (id, username, updated_at) VALUES (1, "bench", ?)',
    [now],
  );
  await db.query(
    'INSERT INTO oauth_clients (id, client_id, client_secret, grant_type_id, updated_at) VALUES (1, "bench", "-", 1, ?)',
    [now],
  );
  await db.query('DELETE FROM settings WHERE `key` = "key_secret"');
  await db.query(
    'INSERT INTO settings (`key`, hash, value) VALUES ("key_secret", "benchsecret", ?)',
    [SECRET],
  );
  const ids = Array.from({ length: USERS }, (_, i) => i);
  await db.batch(
    'INSERT INTO users (id, oauth_client_id, updated_at) VALUES (?, 1, ?)',
    ids.map((i) => [uid(i), now]),
  );
  const inIt = (u, c) => (u + c) % 3 === 0;
  const members = [];
  const messages = [];
  const reads = [];
  let id = 0;
  for (let c = 1; c <= CONVERSATIONS; c++) {
    const mine = ids.filter((u) => inIt(u, c));
    for (const u of mine) members.push([c, uid(u), c % 10 < 3 ? 1 : 0, now]);
    const n = c <= 2 ? 500 : 30;
    for (let k = 0; k < n; k++) {
      const s = mine[k % mine.length];
      messages.push([
        ++id,
        `bench${id}`,
        c,
        uid(s),
        ...sealed(`message ${id}`),
        now,
        now,
      ]);
      if (k < n - (c % 4))
        for (const u of mine) if (u !== s) reads.push([id, uid(u), now]);
    }
  }
  await db.batch(
    'INSERT INTO conversations (id, hash, type, name, created_by, updated_at) VALUES (?, ?, "group", ?, ?, ?)',
    Array.from({ length: CONVERSATIONS }, (_, i) => [
      i + 1,
      `benchconv${i + 1}`,
      `group ${i + 1}`,
      uid(0),
      now,
    ]),
  );
  await db.batch(
    'INSERT INTO conversation_members (conversation_id, user_id, role, is_archived, updated_at) VALUES (?, ?, "member", ?, ?)',
    members,
  );
  await db.batch(
    'INSERT INTO messages (id, hash, conversation_id, sender_id, type, message_conent, message_key, created_at, updated_at) VALUES (?, ?, ?, ?, "text", ?, ?, ?, ?)',
    messages,
  );
  for (let i = 0; i < reads.length; i += 5000)
    await db.batch(
      'INSERT INTO message_reads (message_id, user_id, updated_at) VALUES (?, ?, ?)',
      reads.slice(i, i + 5000),
    );
  // every case the lists treat differently: last activity, pinned, marked, deleted (empty and with messages), hidden, erased
  for (const q of [
    'UPDATE messages SET created_at = created_at - INTERVAL MOD(id * 7919, 100000) SECOND',
    'UPDATE conversation_members SET is_pinned = 1 WHERE MOD(conversation_id, 11) = 0',
    'UPDATE conversation_members SET marked_unread_at = NOW(3) WHERE MOD(conversation_id, 13) = 0',
    'UPDATE conversation_members SET hidden_at = NOW(3) WHERE MOD(conversation_id, 17) = 0',
    'INSERT INTO message_hides (message_id, user_id) SELECT m.id, c.user_id FROM messages m JOIN conversation_members c ON c.conversation_id = m.conversation_id WHERE MOD(m.conversation_id, 34) = 0 OR (MOD(m.conversation_id, 7) = 0 AND MOD(m.id, 3) = 0)',
    'UPDATE messages SET erased_at = NOW(3) WHERE MOD(conversation_id, 19) = 0 AND MOD(id, 4) = 0',
    'UPDATE conversations SET type = "direct" WHERE MOD(id, 9) = 0',
    'INSERT INTO conversation_topics (id, hash, conversation_id, name, created_by, status) SELECT id, CONCAT("benchtopic", id), id, "bench", created_by, MOD(id, 2) FROM conversations WHERE MOD(id, 5) = 0',
    'UPDATE messages SET topic_id = conversation_id WHERE MOD(conversation_id, 5) = 0 AND MOD(id, 30) IN (0, 1, 2, 28, 29)',
    'UPDATE messages m JOIN messages r ON r.id = m.id - 2 AND r.conversation_id = m.conversation_id SET m.replied_message_id = r.id WHERE MOD(m.id, 5) = 0',
    'INSERT INTO message_reactions (message_id, user_id, reaction) SELECT m.id, c.user_id, "like" FROM messages m JOIN conversation_members c ON c.conversation_id = m.conversation_id WHERE MOD(m.id, 6) = 0',
    'INSERT INTO conversation_folders (id, hash, user_id, name, position) SELECT ROW_NUMBER() OVER (ORDER BY id), CONCAT("benchfolder-", id), id, "bench", 1 FROM users',
    'INSERT INTO conversation_folder_items (folder_id, conversation_id, pin_position) SELECT f.id, m.conversation_id, IF(MOD(m.conversation_id, 5) = 0, m.conversation_id, NULL) FROM conversation_folders f JOIN conversation_members m ON m.user_id = f.user_id WHERE MOD(m.conversation_id, 4) < 3',
  ])
    await db.query(q);
  await db.query(
    'ANALYZE TABLE conversations, conversation_members, messages, message_reads',
  );
  console.log(
    `rows: ${members.length} memberships, ${messages.length} messages, ${reads.length} reads`,
  );
}

async function main() {
  const db = await mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port),
    user: url.username,
    password: decodeURIComponent(url.password),
    database: DB,
    bigIntAsNumber: true,
    allowPublicKeyRetrieval: true,
  });
  await seed(db);
  const token = ids((i) =>
    jwt.sign({ sub: uid(i), client_id: 1 }, SECRET, {
      expiresIn: 900,
      issuer: 'moi-chat',
      audience: 'moi-chat-client',
      algorithm: 'HS256',
    }),
  );
  const list = async (i) => {
    const t = performance.now();
    const r = await fetch(
      `http://127.0.0.1:${PORT}/api/v1/conversations?take=100`,
      {
        headers: { authorization: `Bearer ${token[i % USERS]}` },
      },
    );
    const body = await r.json();
    if (r.status !== 200 || !body.data?.length)
      throw new Error(`list ${r.status}`);
    return performance.now() - t;
  };
  const counters = async () => {
    const [c] = await db.query('SHOW GLOBAL STATUS LIKE "Connections"');
    const [t] = await db.query('SHOW GLOBAL STATUS LIKE "Threads_connected"');
    const [q] = await db.query(
      'SELECT SUM(COUNT_STAR) n, SUM(SUM_TIMER_WAIT) / 1e9 ms FROM performance_schema.events_statements_summary_global_by_event_name WHERE EVENT_NAME LIKE "statement/%"',
    );
    return {
      opened: Number(c.Value),
      open: Number(t.Value) - 1,
      n: Number(q.n),
      sql: Number(q.ms),
    };
  };
  const med = (a, p = 0.5) =>
    [...a].sort((x, y) => x - y)[
      Math.min(a.length - 1, Math.floor(a.length * p))
    ];

  /** Runs `work` against a fresh app of that build. */
  async function withApp(dist, work) {
    const app = spawn(process.execPath, [`${dist}/src/main.js`], {
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    try {
      for (let i = 0; ; i++) {
        await sleep(250);
        if (await fetch(`http://127.0.0.1:${PORT}/api`).catch(() => null))
          break;
        if (i > 240 || app.exitCode !== null)
          throw new Error(`${dist} did not start`);
      }
      for (let i = 0; i < 40; i++) await list(i); // code warm, pool as one caller leaves it
      return await work(() => {
        const [cpu, rss] = execFileSync(
          'ps',
          ['-o', 'time=,rss=', '-p', String(app.pid)],
          { encoding: 'utf8' },
        )
          .trim()
          .split(/\s+/);
        return { cpu: sec(cpu) * 1000, rss: rss / 1024 };
      });
    } finally {
      app.kill('SIGTERM');
      await new Promise((r) =>
        app.exitCode === null && app.signalCode === null
          ? app.once('exit', r)
          : r(),
      );
    }
  }

  const ask = async (i, path) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/${path}`, {
      headers: { authorization: `Bearer ${token[i]}` },
    });
    if (r.status !== 200) throw new Error(`${path} ${r.status}`);
    return r.json();
  };
  const answers = new Map();
  for (const dist of DISTS)
    await withApp(dist, async () => {
      const all = {};
      for (let i = 0; i < USERS; i++) {
        for (const path of [
          'conversations?take=100',
          'conversations?take=100&archived=true',
          'conversations/unread?take=100',
          `folders/benchfolder-${uid(i)}?take=100`,
        ])
          all[`${i} ${path}`] = await ask(i, path);
        for (const path of [
          'conversations?take=4',
          `folders/benchfolder-${uid(i)}?take=4`,
        ])
          for (let cursor = '', n = 0; cursor !== null && n < 20; n++) {
            const page = await ask(i, path + cursor);
            all[`${i} ${path} page ${n}`] = page;
            cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : null;
          }
      }
      answers.set(dist, all);
    });
  const base = answers.get(DISTS[0]);
  for (const dist of DISTS.slice(1)) {
    const other = answers.get(dist);
    const keys = [...new Set([...Object.keys(base), ...Object.keys(other)])];
    const diff = keys.filter(
      (key) => JSON.stringify(base[key]) !== JSON.stringify(other[key]),
    );
    console.log(
      `same answers, ${dist} against ${DISTS[0]}: ${keys.length - diff.length} of ${keys.length} ${diff.slice(0, 3).join(' | ')}`,
    );
  }

  for (const k of [1, 6, 20]) {
    const got = new Map(DISTS.map((d) => [d, []]));
    for (let round = 0; round < ROUNDS; round++)
      for (const dist of DISTS)
        got.get(dist).push(
          await withApp(dist, async (ps) => {
            const burst = async () =>
              Math.max(
                ...(await Promise.all(
                  ids((i) => i)
                    .slice(0, k)
                    .map(list),
                )),
              );
            const p0 = ps();
            const before = await counters();
            const first = await burst();
            const mid = await counters();
            const later = [];
            for (let i = 0; i < 20; i++) later.push(await burst());
            const after = await counters();
            const p1 = ps();
            return {
              first,
              later: med(later),
              slow: med(later, 0.95),
              opened: mid.opened - before.opened,
              open: after.open,
              statements: (after.n - mid.n) / (20 * k),
              sql: (after.sql - mid.sql) / (20 * k),
              cpu: (p1.cpu - p0.cpu) / (21 * k),
              rss: p1.rss,
            };
          }),
        );
    for (const [dist, r] of got) {
      const m = (key, d = 0) => med(r.map((x) => x[key])).toFixed(d);
      console.log(
        `${k} at once, ${dist}: first burst ${m('first')} ms (${r.map((x) => x.first.toFixed(0)).join(' ')}), later ${m('later')} ms, p95 ${m('slow')} ms | connections opened by the first burst ${m('opened')}, open after ${m('open')} | per call ${m('statements', 1)} statements, ${m('sql', 1)} ms in MySQL, ${m('cpu', 1)} ms app CPU | RSS ${m('rss')} MB | load ${loadavg()[0].toFixed(1)}`,
      );
    }
  }

  // torn lists: user 0 writes into conversation 3 while user 3 (who has read all of it) asks for the list
  const last = async () =>
    (await db.query('SELECT MAX(id) id FROM messages'))[0].id;
  for (const dist of DISTS)
    await withApp(dist, async () => {
      await db.query(
        'INSERT IGNORE INTO message_reads (message_id, user_id, updated_at) SELECT m.id, ?, NOW() FROM messages m WHERE m.conversation_id = 3 AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.user_id = ?)',
        [uid(3), uid(3)],
      );
      let stop = false;
      const writer = (async () => {
        let id = await last();
        for (let n = 1; !stop; n++) {
          const now = new Date();
          await db.query(
            'INSERT INTO messages (id, hash, conversation_id, sender_id, type, message_conent, message_key, created_at, updated_at) VALUES (?, ?, 3, ?, "text", ?, ?, ?, ?)',
            [++id, `bench${id}`, uid(0), ...sealed(`n${n}`), now, now],
          );
          await sleep(1);
        }
      })();
      let torn = 0;
      let seen = 0;
      const calls = 300;
      for (let i = 0; i < calls; i++) {
        const body = await (
          await fetch(
            `http://127.0.0.1:${PORT}/api/v1/conversations?take=100`,
            { headers: { authorization: `Bearer ${token[3]}` } },
          )
        ).json();
        const rows = body.data.filter((c) => c.hash === 'benchconv3');
        if (
          rows.length === 1 &&
          /^n\d+$/.test(rows[0].last_message?.content ?? '')
        )
          seen++;
        if (
          rows.length !== 1 ||
          (seen && rows[0].last_message.content !== `n${rows[0].unread_count}`)
        )
          torn++;
      }
      stop = true;
      await writer;
      console.log(
        `torn lists, ${dist}: ${torn} of ${calls} (${seen} with a new message)`,
      );
    });
  await db.end();
}
const ids = (fn) => Array.from({ length: USERS }, (_, i) => fn(i));
main().then(
  () => process.exit(0),
  (e) => {
    console.error(
      'bench:',
      String(e?.message ?? e)
        .split('\n')[0]
        .slice(0, 300),
    );
    process.exit(1);
  },
);
