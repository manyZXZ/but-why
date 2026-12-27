import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { prepareExample } from '../support/example.mjs';
import { pages } from '../support/pages.mjs';
import { startPostgres } from '../support/postgres.mjs';

const onlyPrisma = pages.filter((one) => one.with === 'Prisma');
const sets = [
  { name: 'Prisma 7', app: 'scenarios/prisma7', set: 'next7', pages },
  { name: 'Prisma 6', app: 'scenarios/prisma6', set: 'next6', pages: onlyPrisma },
  { name: 'Prisma 5', app: 'scenarios/prisma5', set: 'next5', pages: onlyPrisma },
];
/** What the tool said on every page: by set, then by the page's number. */
const said = new Map(sets.map(({ name }) => [name, new Map()]));

let browser, postgres;
before(async () => { [browser, postgres] = await Promise.all([chromium.launch({ channel: 'chrome' }), startPostgres()]); });
after(() => Promise.all([browser?.close(), postgres?.stop()]));

// ---- Using the page and the tool as a person does

/** The answer to the tool's next question on this page, and what it asked. */
async function answerTo(page, name) {
  const response = await page.waitForResponse((one) => new URL(one.url()).pathname === `/__but-why/api/${name}`);
  const answer = await response.json();
  assert.ok(!answer?.error, `The tool could not answer "${name}": ${answer?.error}`);
  return { asked: response.request().postDataJSON(), answer };
}

/** React works on the page, every request it has sent is answered and nothing changes any more. */
const settled = (page) => page.evaluate(() => new Promise((resolve) => {
  let last = null;
  const look = () => {
    const { requests } = window.__BUT_WHY_PAGE__, element = document.querySelector('main');
    const alive = element && Object.keys(element).some((key) => key.startsWith('__reactFiber$'));
    const now = alive && requests.slice(1).every(({ id }) => id !== null) ? JSON.stringify([requests.map(({ json }) => json), document.body.innerText]) : null;
    if (now !== null && now === last) return resolve();
    last = now;
    setTimeout(look, 100);
  };
  look();
}));

/** Where these texts stand on the screen, one after the other from the top of the page down. Null: one of them is not there. */
const placesOf = (page, texts) => page.evaluate((wanted) => {
  const nodes = [], walker = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let from = 0;
  const places = wanted.map((text) => {
    const left = nodes.slice(from), found = left.find(({ data }) => data.trim() === text) ?? left.find(({ data }) => data.includes(text));
    if (!found) return null;
    from = nodes.indexOf(found) + 1;
    const range = document.createRange(), start = found.data.indexOf(text);
    range.setStart(found, start);
    range.setEnd(found, start + text.length);
    const { left: x, top: y, width, height } = range.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  });
  return places.includes(null) ? null : places;
}, texts);

/** The line of the tool under this point: what it looks like, or null. */
const lineAt = (page, { x, y }) => page.locator('but-why .marks i').evaluateAll((lines, point) => lines.find((line) => {
  const { left, right, top, bottom } = line.getBoundingClientRect();
  return point.x >= left && point.x <= right && point.y >= top - 30 && point.y <= bottom + 2;
})?.className ?? null, { x, y });

/** Opens the page, does what a person does there, holds Alt and clicks every value and the last action. */
async function visit(app, { path: address, use, values }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  try {
    const page = await context.newPage();
    await page.goto(app.url + address);
    assert.ok(await page.evaluate(() => !!window.__BUT_WHY_PAGE__), 'the script of the tool is on the page');
    await settled(page);
    await use(page, app);
    await settled(page);
    const places = await placesOf(page, values.map(([text]) => text));
    assert.ok(places, `the page shows ${values.map(([text]) => text).join(', ')}, but got:\n${await page.locator('main').innerText()}`);

    const [xray, last] = await Promise.all([answerTo(page, 'xray'), answerTo(page, 'last'), page.keyboard.down('Alt')]);
    const texts = xray.asked.items.map(({ text }, index) => ({ text, ...xray.answer[index] }));
    if (texts.some(({ kind }) => ['strong', 'weak', 'cache'].includes(kind))) await page.locator('but-why .marks i').first().waitFor();

    const cards = [];
    const open = page.locator('but-why .card');
    let next = 0;
    for (const [index, [text]] of values.entries()) {
      const at = texts.findIndex((one, i) => i >= next && one.text === text);
      assert.notEqual(at, -1, `the lines were asked for "${text}"`);
      next = at + 1;
      const line = await lineAt(page, places[index]);
      const [{ answer }] = await Promise.all([answerTo(page, 'card'), page.mouse.click(places[index].x, places[index].y)]);
      await open.getByRole('heading', { name: /^Why / }).waitFor();
      cards.push({ xray: texts[at], line, card: answer, text: await open.innerText() });
      await page.keyboard.press('Escape');
      await open.waitFor({ state: 'detached' });
      texts[at].listed = true;
    }

    let action = null;
    const corner = page.locator('but-why .corner button');
    if (last.answer) {
      await corner.click();
      await open.waitFor();
      action = { ...last.answer, corner: await corner.innerText(), text: await open.innerText() };
      await page.keyboard.press('Escape');
    }
    await page.keyboard.up('Alt');
    return { cards, action, others: texts.filter(({ listed }) => !listed) };
  } finally {
    await context.close();
  }
}

// ---- What it said, in short

const siteOf = (seen) => (seen?.site ? `${seen.site.file}:${seen.site.line}` : null);
const nameOf = (cell) => cell && `${cell.table}.${cell.column}, id = ${cell.key ? cell.key.id : '?'}`;
const expectedName = (cell) => cell && `${cell.table}.${cell.column}, id = ${cell.id}`;

function causeOf(diagnosis) {
  if (diagnosis.kind === 'stale') return `stale, written at ${siteOf(diagnosis.writer)}`;
  if (diagnosis.kind === 'lost-update') return `lost write at ${siteOf(diagnosis.winner)} over ${siteOf(diagnosis.overwritten)}`;
  return diagnosis.kind;
}

function whereNotSaved({ rolledBack, errors, tableWrites }) {
  return siteOf({ site: rolledBack ?? errors.find(({ write }) => write)?.site ?? tableWrites.find(({ rows }) => rows === 0)?.site });
}

/** One value of a page: what the tool should say about it and what it said. */
function judgeValue({ site }, [text, cell, cause], { card, line, xray, text: onCard }) {
  const { source, diagnoses } = card, named = 'read' in source ? nameOf(source.read.cell) : null;
  const expected = { text, cell: expectedName(cell), causes: [] }, got = { text, kind: source.kind, cell: named, causes: diagnoses.map(causeOf) };
  if (cause?.stale) expected.causes.push(`stale, written at ${site(...cause.stale)}`);
  if (cause?.lost) expected.causes.push(`lost write at ${site(...cause.lost)} over ${site(...cause.over)}`);
  const lines = cause ? [cause.stale, cause.read, cause.lost, cause.over].filter(Boolean).map((place) => site(...place)) : [];
  return { expected, got, line, xray,
    rightCell: named === expected.cell,
    wrongStrong: source.kind === 'strong' && named !== expected.cell,
    wrongWeak: (source.kind === 'weak' || source.kind === 'cache') && named !== expected.cell,
    wrongCauses: got.causes.filter((one) => !expected.causes.includes(one)),
    // The text for the AI names every line of code that the cause is about, the card the lines that wrote.
    rightCause: cause && named === expected.cell && got.causes.join() === expected.causes.join()
      && lines.every((place) => (place === (cause.read && site(...cause.read)) ? siteOf(card.read) === place : onCard.includes(place) && card.prompt.includes(place))) };
}

function judge(app, page, { cards, action, others }) {
  const values = page.values.map((value, index) => judgeValue(app, value, cards[index]));
  const got = action?.diagnosis ? `not saved, ${action.diagnosis.reason}, ${whereNotSaved(action.diagnosis.request)}` : null;
  const expected = page.last ? `not saved, ${page.last.reason}, ${app.site(...page.last.at)}` : null;
  const place = page.last && app.site(...page.last.at);
  return { page, values, others, action: { expected, got, line: action?.line ?? null },
    healthy: !page.last && !page.values.some(([, , cause]) => cause),
    right: page.last ? got === expected && action.text.includes(place) && action.prompt.includes(place)
      : values.some(({ expected: { causes } }) => causes.length) && values.every(({ rightCause }) => rightCause !== false) };
}

/** For people: what was expected and what came, a line for each value. */
function report({ page, values, others, action, healthy, right }) {
  const lines = values.map(({ expected, got, rightCell, line }) => `    ${expected.text}: ${got.kind}${got.cell ? ` ${got.cell}` : ''}${rightCell ? '' : ` (expected ${expected.cell ?? 'no cell'})`}, `
    + `line ${line ?? 'none'}${got.causes.length ? `, ${got.causes.join('; ')}` : ''}${expected.causes.join() === got.causes.join() ? '' : ` (expected ${expected.causes.join('; ') || 'no cause'})`}`);
  const claims = others.filter(({ kind, stale }) => stale || !['missing', 'computed'].includes(kind)).map(({ text, kind }) => `    other text "${text}": ${kind}`);
  return [`${page.no} ${page.path} (${page.with}): ${healthy ? 'healthy' : right ? 'right' : 'NOT RIGHT'}`, ...lines, ...claims,
    `    last action: ${action.line ?? 'none'}${action.got || action.expected ? `; ${action.got ?? 'no cause'}${action.got === action.expected ? '' : ` (expected ${action.expected ?? 'no cause'})`}` : ''}`].join('\n');
}

// ---- The pages

describe('every page, with npx but-why npm run dev', { concurrency: 2 }, () => {
  for (const { name, app: example, set, pages: chosen } of sets) describe(name, { concurrency: 1 }, () => {
    let app;
    before(async () => {
      const made = await prepareExample(example, set, postgres);
      after(made.stop);
      app = { ...made, ...await made.start(['npm', 'run', 'dev']) };
      // Next.js builds a route when it is asked for first. A person who clicks twice in 1.5 seconds has been there before.
      const routes = (await readdir(path.join(made.folder, 'app/api'), { recursive: true })).filter((file) => path.basename(file) === 'route.ts');
      await Promise.all(routes.map((file) => fetch(`${app.url}/api/${path.dirname(file).replaceAll('\\', '/').replace('[id]', '1')}`, { method: 'OPTIONS' })));
    }, { timeout: 300_000 });

    for (const page of chosen) test(`${page.no} ${page.path}`, { timeout: 120_000 }, async (t) => {
      const result = judge(app, page, await visit(app, page));
      said.get(name).set(page.no, result);
      t.diagnostic(report(result));
      for (const { got, xray, line } of result.values) {
        assert.equal(xray.kind, got.kind, `the line and the card of "${got.text}" say the same`);
        assert.equal(line, xray.stale ? 'stale' : { strong: 'strong', weak: 'weak', cache: 'weak' }[got.kind] ?? null, `the line under "${got.text}"`);
      }
      assert.doesNotMatch(app.output.join(''), /but-why: switched off/);
    });
  });
});

// ---- What the design promises

const all = () => [...said].flatMap(([name, results]) => [...results.values()].map((result) => ({ name, ...result })));
const listOf = (results, what) => results.flatMap((result) => what(result).map((text) => `${result.name}, ${result.page.no}: ${text}`));

test('every page was tried', () => {
  for (const { name, pages: chosen } of sets) assert.deepEqual([...said.get(name).keys()], chosen.map(({ no }) => no), name);
});

test('at least 10 of the 12 planted bugs are named', (t) => {
  for (const { name } of sets) {
    const planted = [...said.get(name).values()].filter(({ healthy }) => !healthy), missed = planted.filter(({ right }) => !right).map(({ page }) => page.no);
    t.diagnostic(`${name}: ${planted.length - missed.length} of ${planted.length} right${missed.length ? `, not ${missed.join(', ')}` : ''}`);
    assert.ok(missed.length <= 2, `${name} misses ${missed.join(', ')}`);
  }
});

test('nothing healthy gets a diagnosis', () => {
  assert.deepEqual(listOf(all(), ({ values, action, others }) => [...values.flatMap(({ got, wrongCauses }) => wrongCauses.map((cause) => `"${got.text}": ${cause}`)),
    ...others.filter(({ stale }) => stale).map(({ text }) => `"${text}": stale`), ...(action.got && action.got !== action.expected ? [action.got] : [])]), []);
});

test('no strong match is wrong', () => {
  assert.deepEqual(listOf(all(), ({ values, others }) => [...values.filter(({ wrongStrong }) => wrongStrong).map(({ got, expected }) => `"${got.text}" from ${got.cell}, not from ${expected.cell}`),
    ...others.filter(({ kind }) => kind === 'strong').map(({ text }) => `"${text}", which is no value`)]), []);
});

test('equal values and requests at the same time still lead to the right row', () => {
  const tricky = all().filter(({ page }) => ['S1', 'S2'].includes(page.no));
  assert.deepEqual(listOf(tricky, ({ values }) => values.filter(({ rightCell }) => !rightCell).map(({ got, expected }) => `"${got.text}": ${got.kind} ${got.cell}, not ${expected.cell}`)), []);
});

test('Prisma 5, 6 and 7 give the same answers', () => {
  const answersOf = (name) => Object.fromEntries(onlyPrisma.map(({ no }) => {
    const { values, others, action } = said.get(name).get(no);
    return [no, { values: values.map(({ got }) => got), others, action }];
  }));
  for (const name of ['Prisma 6', 'Prisma 5']) assert.deepEqual(answersOf(name), answersOf('Prisma 7'), name);
});
