import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * chat-one-db-pool: one database client for the whole service. A module that lists PrismaService as its own provider
 * gets a second client with its own pool. (AppModule itself is not imported: jest has no mapping for its 'src/...'
 * imports, so the module files are read.)
 */
describe('one PrismaService', () => {
  const src = join(__dirname, '../../..');
  const modules = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.module.ts'))
    .map((f) => ({ f, text: readFileSync(join(src, f), 'utf8') }));

  it('only PrismaModule provides it, and AppModule imports PrismaModule', () => {
    expect(modules.length).toBeGreaterThan(15);
    const own = modules.filter(({ text }) => {
      const list = text.slice(text.indexOf('providers: ['));
      // a factory may take it as an argument or in `inject`
      return (
        /providers: \[/.test(text) &&
        /^\s*PrismaService,$|[[,] ?PrismaService[,\]]/m.test(
          list.replace(/inject: \[[^\]]*\]/g, '').replace(/\([^()]*\) =>/g, ''),
        )
      );
    });
    expect(own.map((m) => m.f)).toEqual([
      'core/services/prisma/prisma.module.ts',
    ]);
    const prisma = modules.find((m) => m.f.endsWith('prisma.module.ts'))!.text;
    expect(prisma).toMatch(/@Global\(\)/);
    const app = modules.find((m) => m.f === 'app.module.ts')!.text;
    expect(app).toMatch(/imports: \[[\s\S]*\n {4}PrismaModule,/);
  });
});
