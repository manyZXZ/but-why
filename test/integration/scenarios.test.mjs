import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { installSets } from '../../scripts/fixture.mjs';
import { prepareExample } from '../support/example.mjs';
import { pages } from '../support/pages.mjs';
import { visit } from '../support/person.mjs';
import { startPostgres } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';

const onlyPrisma = pages.filter((one) => one.with === 'Prisma');
const sets = [
  { name: 'Prisma 7', app: 'scenarios/prisma7', set: 'next7', pages },
  { name: 'Prisma 6', app: 'scenarios/prisma6', set: 'next6', pages: onlyPrisma },
  { name: 'Prisma 5', app: 'scenarios/prisma5', set: 'next5', pages: onlyPrisma },
];
/** What the tool said on every page: by set, then by the page's number. */
const said = new Map(sets.map(({ name }) => [name, new Map()]));

let browser, postgres;
before(() => installSets(...sets.map(({ set }) => set)));
before(async () => { [browser, postgres] = await Promise.all([chromium.launch({ channel: 'chrome' }), startPostgres()]); });
after(() => Promise.all([browser?.close(), postgres?.stop()]));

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
  // The card and the text for the AI name the lines that wrote. The line that read stands only in the card's data.
  const wrote = [cause?.stale, cause?.lost, cause?.over].filter(Boolean).map((place) => site(...place));
  const rightLines = wrote.every((place) => onCard.includes(place) && card.prompt.includes(place)) && (!cause?.read || siteOf(card.read) === site(...cause.read));
  return { expected, got, line, xray, label: card.label,
    rightCell: named === expected.cell,
    wrongStrong: source.kind === 'strong' && named !== expected.cell,
    wrongCauses: got.causes.filter((one) => !expected.causes.includes(one)),
    right: named === expected.cell && got.causes.join() === expected.causes.join() && rightLines && (!cause?.cached || onCard.includes('may have come from a cache')) };
}

function judge(app, page, { cards, action, others }) {
  const values = page.values.map((value, index) => judgeValue(app, value, cards[index]));
  const got = action?.diagnosis ? `not saved, ${action.diagnosis.reason}, ${whereNotSaved(action.diagnosis.request)}` : null;
  const expected = page.last ? `not saved, ${page.last.reason}, ${app.site(...page.last.at)}` : null;
  const place = page.last && app.site(...page.last.at);
  const planted = values.filter((one) => one.expected.causes.length);
  return { page, values, others, action: { expected, got, line: action?.line ?? null },
    healthy: !page.last && !planted.length,
    right: page.last ? got === expected && action.text.includes(place) && action.prompt.includes(place) : planted.every((one) => one.right) };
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
    let made, app;
    after(() => made?.stop());
    before(async () => {
      made = await prepareExample(example, set, postgres);
      app = { ...made, ...await made.start(['npm', 'run', 'dev']) };
      // Next.js builds a route when it is asked for first. A person who clicks twice in 1.5 seconds has been there before.
      const routes = (await readdir(path.join(made.folder, 'app/api'), { recursive: true })).filter((file) => path.basename(file) === 'route.ts');
      await Promise.all(routes.map((file) => fetch(`${app.url}/api/${path.dirname(file).replaceAll('\\', '/').replace('[id]', '1')}`, { method: 'OPTIONS' })));
    }, { timeout: allowed(300_000) });

    for (const page of chosen) test(`${page.no} ${page.path}`, { timeout: allowed(120_000) }, async (t) => {
      const result = judge(app, page, await visit(browser, app, page));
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

test('at least 10 of the 12 planted bugs are named, whatever the version of Prisma', (t) => {
  for (const { name } of sets) {
    const results = pages.map(({ no }) => said.get(name).get(no) ?? said.get('Prisma 7').get(no)), planted = results.filter(({ healthy }) => !healthy);
    const missed = planted.filter(({ right }) => !right).map(({ page }) => page.no);
    t.diagnostic(`${name}: ${planted.length - missed.length} of ${planted.length}${missed.length ? `, not ${missed.join(', ')}` : ''}`);
    assert.equal(planted.length, 12);
    assert.ok(planted.length - missed.length >= 10, `${name} misses ${missed.join(', ')}`);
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

test('a total that the server adds up is called computed', () => {
  const { values } = said.get('Prisma 7').get('S4');
  assert.deepEqual(values.at(-1).got, { text: '€37.50', kind: 'computed', cell: null, causes: [] });
});

test('a number in a sentence of the page comes from no cell, though a page that was open before had one like it', () => {
  for (const { name } of sets) {
    assert.ok(said.get(name).get('S2').values.some(({ expected }) => expected.text === '30'), 'a player has level 30');
    const { got, label } = said.get(name).get('S5').values.at(-1);
    assert.deepEqual([got, label], [{ text: '30', kind: 'missing', cell: null, causes: [] }, null], name);
  }
});

test('equal values and requests at the same time still lead to the right row', () => {
  const tricky = all().filter(({ page }) => ['S1', 'S2'].includes(page.no));
  assert.deepEqual(listOf(tricky, ({ values }) => values.filter(({ rightCell }) => !rightCell).map(({ got, expected }) => `"${got.text}": ${got.kind} ${got.cell}, not ${expected.cell}`)), []);
});

test('Prisma 5, 6 and 7 give the same answers', () => {
  const answersOf = (name) => Object.fromEntries(onlyPrisma.map(({ no }) => {
    const { values, action } = said.get(name).get(no);
    return [no, { values: values.map(({ got, line }) => ({ ...got, line })), action }];
  }));
  for (const name of ['Prisma 6', 'Prisma 5']) assert.deepEqual(answersOf(name), answersOf('Prisma 7'), name);
});
