import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { installSets } from '../../scripts/fixture.mjs';
import { nodeBinary } from '../../scripts/with-node.mjs';
import { until } from '../support/app.mjs';
import { prepareExample } from '../support/example.mjs';
import { visit } from '../support/person.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';
import { ended, idsReadBy, nextDev, SETS, startNext, trace } from '../support/trace.mjs';

const range = (count) => Array.from({ length: count }, (_, n) => n);

/** Whatever stops the tool or a part of it, it says so in the app's terminal. */
const stillOn = (app) => assert.doesNotMatch(app.output.join(''), /but-why:/);

const NODES = ['22.15.0', '22.24.0', '24.24.0', '26.15.1'];

let browser;
before(() => Promise.all([installSets(...new Set(Object.values(SETS))), ...NODES.map(nodeBinary)]));
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(() => browser?.close());

describe('from the screen to the line of code in next dev', { concurrency: 3 }, () => {
  for (const node of NODES) for (const orm of ['drizzle', 'prisma7', 'prisma6']) {
    test(`${orm}, Node ${node}`, { timeout: allowed(240_000) }, async (t) => {
      const app = await startNext(orm, node);
      t.after(app.stop);
      const page = await browser.newPage();
      t.after(() => page.close());
      const fromScreen = async () => {
        const ids = await page.evaluate(() => window.__BUT_WHY_PAGE__.requests.flatMap(({ id }) => id ?? []));
        await ended(app.events, ids);
        return trace(app.events, ids, await page.getByTestId('coins').textContent());
      };
      const write = app.site('app/api/buy/route.ts', 'WRITE:buy');

      await page.goto(`${app.url}/client`);
      await page.getByRole('button', { name: 'Buy' }).click();
      await page.getByTestId('coins').getByText('20', { exact: true }).waitFor();
      assert.deepEqual(await fromScreen(), { read: app.site('app/api/me/route.ts', 'READ:me'), write });

      await page.goto(`${app.url}/server`);
      assert.deepEqual(await fromScreen(), { read: app.site('app/server/page.tsx', 'READ:me'), write });

      // Drizzle's pool has 10 connections. Prisma may ask for several rows with one query.
      const hits = await app.getAtOnce(range(20).map((n) => `/api/me?id=u${n + 1}`), orm === 'drizzle' ? 10 : 1);
      await ended(app.events, hits.map(({ requestId }) => requestId));
      for (const { id, requestId } of hits) assert.deepEqual(idsReadBy(app.events, requestId), [id]);
      stillOn(app);
    });
  }

  for (const node of ['22.24.0', '26.15.1']) {
    test(`Drizzle that arrives while the server runs, Node ${node}`, { timeout: allowed(240_000) }, async (t) => {
      const app = await startNext('drizzle', node);
      t.after(app.stop);
      const queriesOf = async (address, options) => {
        const { status, requestId } = await app.get(address, options);
        assert.equal(status, 200);
        await ended(app.events, [requestId]);
        return app.events.filter((event) => event.t === 'sql' && event.requestId === requestId).map(({ via, site }) => ({ via, site }));
      };
      assert.deepEqual(await queriesOf('/api/health'), []);

      const file = path.join(app.folder, 'app/api/health/route.ts');
      const source = await readFile(file, 'utf8');
      const answer = 'return Response.json({ ok: true });';
      assert.ok(source.includes(answer));
      await writeFile(file, [
        "import { eq } from 'drizzle-orm';",
        "import { db } from '@/lib/db';",
        "import { users } from '@/lib/schema';",
        '',
        source.replace(answer, "return Response.json(await db.select().from(users).where(eq(users.id, 'u9'))); // READ:health"),
      ].join('\n'));
      await until(async () => (await app.get('/api/health')).body.includes('u9'), 'the edited route');

      const via = 'drizzle';
      assert.deepEqual(await queriesOf('/api/health'), [{ via, site: app.site('app/api/health/route.ts', 'READ:health') }]);
      assert.deepEqual(await queriesOf('/api/buy', { method: 'POST' }),
        ['READ:buy', 'WRITE:buy'].map((mark) => ({ via, site: app.site('app/api/buy/route.ts', mark) })));
      stillOn(app);
    });
  }

  for (const node of ['22.15.0', '26.15.1']) {
    test(`code that is edited while the server runs, Node ${node}`, { timeout: allowed(240_000) }, async (t) => {
      const app = await startNext('drizzle', node);
      t.after(app.stop);
      const write = async (file, text) => {
        await mkdir(path.dirname(path.join(app.folder, file)), { recursive: true });
        await writeFile(path.join(app.folder, file), text);
      };
      /** The first answer that has this text comes from a query in the line that has the mark now. */
      const expectLine = async (address, text, file, mark) => {
        let answer;
        await until(async () => (answer = await app.get(address)).body.includes(text), `${text} at ${address}`, allowed(60_000));
        await ended(app.events, [answer.requestId]);
        const sites = app.events.filter((event) => event.t === 'sql' && event.requestId === answer.requestId).map(({ site }) => site);
        assert.deepEqual(sites, [app.site(file, mark)], `${text} at ${address}`);
      };

      const route = 'app/api/me/route.ts';
      const source = await readFile(path.join(app.folder, route), 'utf8');
      const answering = (text) => source.replace('Response.json(user)', `Response.json({ ...user, text: '${text}' })`);
      await expectLine('/api/me', 'u1', route, 'READ:me');
      await write(route, `// one line more\n${answering('moved')}`);
      await expectLine('/api/me', 'moved', route, 'READ:me');
      // With a new import Next.js reads the whole chunk after the update.
      await write('lib/price.ts', 'export const price = 30;\n');
      await write(route, `import { price } from '@/lib/price';\n\nexport const maxDuration = 30;\n${answering('imports').replace('text:', 'price, text:')}`);
      await expectLine('/api/me', 'imports', route, 'READ:me');

      const lib = 'lib/players.ts';
      await write('app/api/player/route.ts', "import { findPlayer } from '@/lib/players';\n\nexport const GET = async () => Response.json(await findPlayer('u4'));\n");
      await write('app/player/page.tsx', `import { findPlayer } from '@/lib/players';

export const dynamic = 'force-dynamic';

export default async function Player() {
  return <pre>{JSON.stringify(await findPlayer('u3'))}</pre>;
}
`);
      for (const [text, before] of [['new', ''], ['moved', '// one line more\n'], ['imports', "import { price } from './price';\n\nexport { price };\n"]]) {
        await write(lib, `${before}import { eq } from 'drizzle-orm';
import { db } from './db';
import { users } from './schema';

export async function findPlayer(id: string) {
  const [player] = await db.select().from(users).where(eq(users.id, id)); // READ:lib
  return { ...player, text: 'lib-${text}' };
}
`);
        // The route and the page get the edit each as a module of their own.
        for (const address of ['/api/player', '/player', '/api/player']) await expectLine(address, `lib-${text}`, lib, 'READ:lib');
      }
      stillOn(app);
    });
  }
});

/** The cell and the line that a card names for its value. */
const namedBy = ({ read }) => read && `${read.cell.table}.${read.cell.column} of ${read.cell.key?.id}, read at ${read.site?.file}:${read.site?.line}`;

// Next.js writes an error to the console when somebody looks into the `params` that it hands to a component in the browser.
describe('Alt on a page that uses params in next dev', { concurrency: 3 }, () => {
  let postgres;
  before(async () => { postgres = await startPostgres(); });
  after(() => postgres?.stop());

  for (const [orm, set] of Object.entries(SETS)) test(`Alt, ${orm}, Node 26.15.1`, { timeout: allowed(240_000) }, async (t) => {
    const example = await prepareExample(`next/${orm}`, set, postgres);
    t.after(example.stop);
    const app = await example.start(await nextDev(example.folder, '26.15.1'));
    // The app has no icon, and the browser asks for one when it likes. Next.js must not build its answer while the page is open.
    await fetch(`${app.url}/favicon.ico`);

    const messages = [];
    let beforeAlt;
    const { cards } = await visit(browser, app, {
      path: '/players/2?size=5',
      use: async () => {
        const count = (start) => messages.filter((message) => message.startsWith(`log: ${start}`)).length;
        await until(() => count('[HMR] connected') && count('[Fast Refresh] rebuilding') === count('[Fast Refresh] done'), 'the last message of Next.js');
        beforeAlt = [...messages];
      },
      values: [['50'], ['50']], // All players have 50 coins. These are the first two rows.
    }, (page) => {
      page.on('pageerror', (error) => messages.push(`uncaught: ${error.message}`));
      page.on('console', (message) => {
        if (!message.location().url.endsWith('/favicon.ico')) messages.push(`${message.type()}: ${message.text()}`);
      });
    });

    // On a slow disk Next.js hears of a file late and builds again.
    const own = (all) => all.filter((message) => !message.startsWith('log: [Fast Refresh]'));
    assert.deepEqual(own(messages), own(beforeAlt), 'nothing new in the console during the X-ray and after the clicks');
    const site = example.site('app/players/[page]/page.tsx', 'READ:players');
    assert.deepEqual(cards.map(({ card }) => namedBy(card)), ['u14', 'u15'].map((id) => `users.coins of ${id}, read at ${site}`));
  });
});
