import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { startApp, until } from '../support/app.mjs';
import { freePort } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

// Values that no database gave, in the development servers that people use: the card names the file and the line.

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(() => browser?.close());

/** Alt+click on this value: the lines of the card, its boxes and the text for the AI. */
async function ask(page, place) {
  const card = page.locator('but-why .card'), text = await place.textContent();
  await page.waitForTimeout(450);                            // two taps on Alt within 400 ms lock the mode
  const { x, y, width, height } = await place.boundingBox();
  await page.keyboard.down('Alt');
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.up('Alt');
  await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
  const lines = await card.locator('dt').evaluateAll((names) => names.map((name) => [name.textContent, name.nextElementSibling.textContent]));
  const answer = { text, title: await card.locator('h2').textContent(), ...Object.fromEntries(lines), boxes: await card.locator('.hint').allTextContents(), causes: await card.locator('.cause:not(.hint)').count(),
    prompt: await card.locator('pre').evaluate((pre) => pre.textContent) };
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  return answer;
}

const vite = ['../../node_modules/vite/bin/vite.js', '--strictPort', '--port'], next = ['../../node_modules/next/dist/bin/next', 'dev', '--port'], astro = ['../../node_modules/astro/bin/astro.mjs', 'dev', '--port'];
/** The lines where each text stands. `guessed`: the framework does not say who gave the component its value. */
const cases = [
  { name: 'html', set: 'vite19', command: vite },
  { name: 'react', set: 'vite19', command: vite, hand: 'src/App.tsx:10', shows: 'src/Price.tsx:4', gives: 'src/App.tsx:11', sum: 'src/App.tsx:12', data: 'src/data/plans.ts:5' },
  { name: 'react', set: 'vite18', command: vite, hand: 'src/App.tsx:10', shows: 'src/Price.tsx:4', gives: 'src/App.tsx:11', sum: 'src/App.tsx:12', data: 'src/data/plans.ts:5' },
  { name: 'vue', set: 'nuxt', command: vite, hand: 'src/App.vue:9', shows: 'src/Price.vue:6', gives: 'src/App.vue:10', sum: 'src/App.vue:11' },
  { name: 'svelte', set: 'sveltekit', command: vite, hand: 'src/App.svelte:7', sum: 'src/App.svelte:8' },
  { name: 'next', set: 'next7', command: next, hand: 'app/page.tsx:8', shows: 'app/Price.tsx:6', gives: 'app/page.tsx:9', sum: 'app/page.tsx:10' },
  { name: 'astro', set: 'astro', command: astro, hand: 'src/pages/index.astro:7', shows: 'src/components/Price.astro:4', gives: 'src/pages/index.astro:8', sum: 'src/pages/index.astro:9', guessed: true },
];

before(() => installSets(...new Set(cases.map(({ set }) => set))));

describe('values in the code', { concurrency: 3 }, () => {
  for (const { name, set, command, hand, shows, gives, sum, data, guessed } of cases) test(`${name} (${set})`, { timeout: allowed(120_000) }, async (t) => {
    const folder = await makeFixture(`code/${name}`, set), temp = await mkdtemp(path.join(temporary, 'bw-in-code-'));
    let app;
    t.after(async () => {
      await app?.stop();                                     // it holds the folder
      for (const place of [folder, temp]) await rm(place, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    });
    const port = await freePort(), url = `http://localhost:${port}`;
    app = await startApp([process.execPath, cli, process.execPath, path.join(folder, command[0]), ...command.slice(1), String(port)],
      { cwd: folder, port, env: { NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8', ASTRO_TELEMETRY_DISABLED: '1', NEXT_TELEMETRY_DISABLED: '1' } });
    await until(() => fetch(url, { headers: { accept: 'text/html' } }).then(({ ok }) => ok, () => false), `the first page of ${name}`, allowed(60_000));
    const context = await browser.newContext({ locale: 'en-US' }), page = await context.newPage(), said = [];
    page.setDefaultTimeout(10_000);
    t.after(() => context.close());
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.reload({ waitUntil: 'networkidle' });         // Vite may have prepared a package and loaded the page again
    page.on('console', (message) => { if (['warning', 'error'].includes(message.type()) && !message.location().url.endsWith('/favicon.ico')) said.push(message.text()); });
    page.on('pageerror', (error) => said.push(String(error)));

    if (name === 'html') {
      const twin = await ask(page, page.locator('.price').nth(2));
      assert.equal(twin.title, 'Why 1.499 TL?');
      assert.deepEqual([twin.Source, twin.Place, twin['In the code'], twin['Shown by']], ['written by hand, it did not come from the database', 'index.html:9', '<span class="price">1.499 TL</span>', undefined]);
      assert.deepEqual(twin.boxes, ['The same number is in 2 more placesindex.html:8, a.js:1. You did not click those.']);
      assert.equal(twin.causes, 0);
      assert.equal(twin.prompt, ['Value on screen: 1.499 TL (page /, next to "Dev")', 'Source: written by hand, it did not come from the database', 'Place: index.html:9', 'In the code: <span class="price">1.499 TL</span>',
        'The same number is also here, but this is not what was clicked: index.html:8, a.js:1', 'Task: This is the only place to change. If the user did not say what it should be, ask. Do not touch unrelated code.'].join('\n'));
      const total = await ask(page, page.locator('#total'));
      assert.deepEqual([total.Source, total['Shown by'], total.Place], ['may be computed, this number is not in the code', 'a.js:1', undefined]);
      assert.deepEqual(said, []);
      return;
    }

    const written = await ask(page, page.locator('em'));
    assert.equal(written.title, 'Why 250 TL?');
    assert.deepEqual([written.Source, written.Place, written['In the code']], ['written by hand, it did not come from the database', hand, '<em>250 TL</em>']);
    if (gives) {
      const given = await ask(page, page.locator('.price').last());
      assert.deepEqual([given.Source, given.Place, given['Shown by']], [`a fixed number in the code, ${data ? 7750 : 1499}${guessed ? ' (possible match)' : ''}`, gives, shows]);
      assert.match(given.boxes[0], /^The screen shows it differentlyThe code says \d+, the page makes it [\d.]+( TL)?\.$/);
      assert.match(given.prompt, guessed ? /First confirm in the code/ : /This is the only place to change/);
    }
    if (data) {
      const plan = await ask(page, page.locator('.price').nth(1));
      assert.deepEqual([plan.Source, plan.Place, plan['Shown by']], ['a fixed number in the code, 1499 (possible match)', data, shows]);
      assert.match(plan.prompt, /\nHanded over: src\/App\.tsx:9\nIn the code: \{ name: 'Pro', price: 1499 \},\n/);
      assert.match(plan.prompt, /First confirm in the code/);
    }
    const total = await ask(page, page.locator('strong'));
    assert.deepEqual([total.Source, total['Shown by'], total.Place], ['may be computed, this number is not in the code', sum, undefined]);
    assert.deepEqual(total.boxes, ['I did not see the calculation itselfLook at the code that makes the value of total.']);
    assert.deepEqual(said, []);
  });
});
