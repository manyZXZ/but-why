import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { until } from '../support/app.mjs';
import { prepareExample } from '../support/example.mjs';
import { visit } from '../support/person.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { ended, idsReadBy, nextDev, SETS, startNext, trace } from '../support/trace.mjs';

const range = (count) => Array.from({ length: count }, (_, n) => n);

/** Whatever stops the tool or a part of it, it says so in the app's terminal. */
const stillOn = (app) => assert.doesNotMatch(app.output.join(''), /but-why:/);

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(() => browser?.close());

describe('from the screen to the line of code in next dev', { concurrency: 3 }, () => {
  for (const node of ['22.15.0', '22.24.0', '24.24.0', '26.15.1']) for (const orm of ['drizzle', 'prisma7', 'prisma6']) {
    test(`${orm}, Node ${node}`, { timeout: 240_000 }, async (t) => {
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
    test(`Drizzle that arrives while the server runs, Node ${node}`, { timeout: 240_000 }, async (t) => {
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
});

/** The cell and the line that a card names for its value. */
const namedBy = ({ read }) => read && `${read.cell.table}.${read.cell.column} of ${read.cell.key?.id}, read at ${read.site?.file}:${read.site?.line}`;

// Next.js writes an error to the console when somebody looks into the `params` that it hands to a component in the browser.
describe('Alt on a page that uses params in next dev', { concurrency: 3 }, () => {
  let postgres;
  before(async () => { postgres = await startPostgres(); });
  after(() => postgres?.stop());

  for (const [orm, set] of Object.entries(SETS)) test(`Alt, ${orm}, Node 26.15.1`, { timeout: 240_000 }, async (t) => {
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
        await until(() => messages.includes('log: [HMR] connected'), 'the last message of Next.js');
        beforeAlt = [...messages];
      },
      values: [['50'], ['50']], // All players have 50 coins. These are the first two rows.
    }, (page) => {
      page.on('pageerror', (error) => messages.push(`uncaught: ${error.message}`));
      page.on('console', (message) => {
        if (!message.location().url.endsWith('/favicon.ico')) messages.push(`${message.type()}: ${message.text()}`);
      });
    });

    assert.deepEqual(messages, beforeAlt, 'nothing new in the console during the X-ray and after the clicks');
    const site = example.site('app/players/[page]/page.tsx', 'READ:players');
    assert.deepEqual(cards.map(({ card }) => namedBy(card)), ['u14', 'u15'].map((id) => `users.coins of ${id}, read at ${site}`));
  });
});
