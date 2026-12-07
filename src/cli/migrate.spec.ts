/** chat-migrations-empty-db: what scripts/migrate.cjs hands to Prisma. The three database tests: scripts/migrate-check.cjs. */
interface Row {
  migration_name: string;
  checksum: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
}
interface File {
  name: string;
  sql: string;
}
interface Plan {
  target: string;
  copy: (File & { apply: boolean; changed: boolean })[];
  unknown: string[];
}
const { plan, sha, withCollation, readFiles } = jest.requireActual<{
  plan: (i: {
    files: File[];
    recorded: Row[];
    tables: number;
    collation: string | null;
  }) => Plan;
  sha: (text: string) => string;
  withCollation: (sql: string, collation: string) => string;
  readFiles: (dir: string) => File[];
}>('../../scripts/migrate.cjs');

const UNI = 'utf8mb4_unicode_ci';
const GEN = 'utf8mb4_general_ci';
const files: File[] = [
  { name: '0_init', sql: `CREATE TABLE users (id CHAR(26)) COLLATE ${UNI};` },
  { name: '1_old', sql: `CREATE TABLE blocked (id CHAR(26)) COLLATE ${GEN};` },
  {
    name: '2_new',
    sql: `CREATE TABLE polls (id CHAR(26), h CHAR(64) COLLATE utf8mb4_bin) COLLATE ${UNI};`,
  },
];
const ran = (name: string, sql: string, over: Partial<Row> = {}): Row => ({
  migration_name: name,
  checksum: sha(sql),
  finished_at: new Date(0),
  rolled_back_at: null,
  ...over,
});

describe('chat migrate plan', () => {
  it('an empty database gets every migration with one collation, utf8mb4_bin columns stay', () => {
    const p = plan({ files, recorded: [], tables: 0, collation: null });
    expect(p.target).toBe(UNI);
    expect(p.copy.map((m) => [m.apply, m.changed])).toEqual([
      [true, false],
      [true, true],
      [true, false],
    ]);
    expect(p.copy.map((m) => m.sql).join()).not.toContain(GEN);
    expect(p.copy[2].sql).toContain('utf8mb4_bin');
  });

  it('applied migrations keep the bytes that the database recorded, as written or with one collation', () => {
    for (const old of [files[1].sql, withCollation(files[1].sql, UNI)]) {
      const p = plan({
        files,
        recorded: [ran('0_init', files[0].sql), ran('1_old', old)],
        tables: 2,
        collation: UNI,
      });
      expect(p.copy[1]).toMatchObject({ sql: old, apply: false });
      expect(p.copy.filter((m) => m.apply).map((m) => m.name)).toEqual([
        '2_new',
      ]);
    }
  });

  it('a general_ci database gets the new tables in general_ci', () => {
    const p = plan({
      files,
      recorded: [ran('0_init', files[0].sql), ran('1_old', files[1].sql)],
      tables: 2,
      collation: GEN,
    });
    expect(p.copy[0]).toMatchObject({ sql: files[0].sql, apply: false });
    expect(p.copy[2]).toMatchObject({ apply: true, changed: true });
    expect(p.copy[2].sql).toContain(GEN);
    expect(p.copy[2].sql).not.toContain(UNI);
  });

  it('stops when an applied file matches no variant', () => {
    expect(() =>
      plan({
        files,
        recorded: [ran('0_init', 'something else')],
        tables: 1,
        collation: UNI,
      }),
    ).toThrow(/0_init: the database ran another version of this file/);
  });

  it('stops on an unfinished migration, but a rolled back one is applied again', () => {
    const base = ran('0_init', files[0].sql);
    const failed = ran('1_old', files[1].sql, { finished_at: null });
    const input = { files, tables: 1, collation: UNI };
    expect(() => plan({ ...input, recorded: [base, failed] })).toThrow(
      /did not finish: 1_old/,
    );
    const p = plan({
      ...input,
      recorded: [base, { ...failed, rolled_back_at: new Date(0) }],
    });
    expect(p.copy[1].apply).toBe(true);
  });

  it('stops on a database that is not ours, has no history, or has a collation that is not utf8mb4', () => {
    const none = { files, recorded: [] };
    expect(() => plan({ ...none, tables: 3, collation: null })).toThrow(
      /no users.id/,
    );
    expect(() => plan({ ...none, tables: 3, collation: UNI })).toThrow(
      /no migration history/,
    );
    expect(() =>
      plan({
        files,
        recorded: [ran('0_init', files[0].sql)],
        tables: 3,
        collation: 'latin1_swedish_ci',
      }),
    ).toThrow(/latin1_swedish_ci/);
  });

  it('names migrations that only the database has', () => {
    const p = plan({
      files: files.slice(0, 1),
      recorded: [ran('0_init', files[0].sql), ran('1_old', files[1].sql)],
      tables: 2,
      collation: UNI,
    });
    expect(p.unknown).toEqual(['1_old']);
  });

  it('the real files: an empty database sees one collation besides utf8mb4_bin', () => {
    const real = readFiles(`${__dirname}/../../prisma/migrations`);
    const p = plan({ files: real, recorded: [], tables: 0, collation: null });
    const used = new Set(
      p.copy.flatMap((m) => m.sql.match(/utf8mb4_\w+/g) ?? []),
    );
    expect([...used].sort()).toEqual(['utf8mb4_bin', UNI]);
  });
});
