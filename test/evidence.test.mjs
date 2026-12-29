import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { findSource } from '../dist/collector/match.js';
import { HistoryStore } from '../dist/collector/store.js';
import { byId, counting, first, grouped, rest } from './fixtures/evidence/sets.mjs';
import { allowed } from './support/speed.mjs';

const place = (path) => fileURLToPath(new URL(path, import.meta.url));
const LOCALES = ['en-US'], REACTS = { 19: '', 18: '-18' };
const collector = bundle([], { globalName: 'collector',
  stdin: { contents: 'export * from "./evidence.js"; export { isDropped, startNet } from "./net.js"; export { piecesOf } from "./pick.js";', resolveDir: place('../dist/overlay') } });
const files = new Map();
let browser;

before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true }); });
after(async () => { await browser?.close(); });

async function bundle(entryPoints, options) {
  const { outputFiles } = await build({ entryPoints, bundle: true, write: false, format: 'iife', target: 'es2022', logLevel: 'error', ...options });
  return outputFiles[0].text;
}
/** A page file with this React. */
function fixture(file, version) {
  const name = `${file} ${version}`, suffix = REACTS[version];
  if (!files.has(name)) files.set(name, bundle([place(`./fixtures/evidence/${file}.jsx`)], { jsx: 'automatic', jsxDev: true, define: { 'process.env.NODE_ENV': '"development"' },
    alias: { react: place(`../node_modules/react${suffix}`), 'react-dom': place(`../node_modules/react-dom${suffix}`) } }));
  return files.get(name);
}

/**
 * Opens a page and waits until all of it is there: every text that is asked about, and three frames without a change.
 * `answer`: the page is at a real address, this answers its requests, and the page script keeps the list of them. `slow`: the answer ends once the tool has given it up.
 */
async function open(version, file, name, { data = {}, texts = [], tab, answer } = {}) {
  const page = tab ?? await browser.newPage();
  if (!tab) page.errors = [];
  if (!tab) page.on('pageerror', (error) => page.errors.push(error.message)).on('console', (message) => message.type() === 'error' && page.errors.push(message.text()));
  const html = '<div id="root"></div>';
  if (answer) await page.route('**/*', (route) => {
    const request = route.request(), { pathname, search } = new URL(request.url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (/^\/(?:__but-why|favicon)/.test(pathname)) return route.fulfill({ status: 204 });
    const { id, json, slow, late } = answer(`${pathname}${search}`, request.postDataJSON());
    return route.fulfill({ json, headers: { ...(id && { 'x-but-why-request': id }), ...((slow || late) && { 'x-slow': slow ? 'dropped' : 'gone' }) } });
  });
  await page.goto(answer ? 'http://shop.localhost/' : 'about:blank');
  if (!answer) await page.setContent(html);
  await page.evaluate(([answers, wanted]) => { window.data = answers; window.page = wanted; }, [data, name]);
  await page.addScriptTag({ content: await collector });
  if (answer) await page.evaluate(() => {
    const { fetch } = window;
    window.fetch = async (...args) => {
      const answer = await fetch(...args);
      if (!answer.headers.has('x-slow')) return answer;
      const body = new Uint8Array(await answer.arrayBuffer()), { pathname } = new URL(answer.url), { requests } = window.__BUT_WHY_PAGE__;
      const isOver = () => (answer.headers.get('x-slow') === 'gone' ? requests.every(({ path }) => path !== pathname) : requests.some(collector.isDropped));
      return new Response(new ReadableStream({ async pull(control) {
        while (!isOver()) await new Promise(requestAnimationFrame);
        control.enqueue(body);
        control.close();
      } }), answer);
    };
    collector.startNet(null);
  });
  await page.addScriptTag({ content: await fixture(file, version) });
  await page.evaluate(() => {
    /** What the page script asks about in this element: its first text that says something. */
    window.textIn = (name) => {
      const walker = document.createTreeWalker(document.querySelector(`[data-t="${name}"]`) ?? document.createElement('i'), NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !/[\p{L}\p{N}]/u.test(node.data)) node = walker.nextNode();
      return node;
    };
    window.fiberOf = (element) => element[Object.keys(element).find((name) => name.startsWith('__reactFiber$'))];
    /** Writes down who made this, as React does it for what a server component returned. */
    window.own = (fiber, owner) => { for (const copy of [fiber, fiber.alternate]) if (copy) copy._debugOwner = owner; };
    window.ask = (name, part, requests = window.__BUT_WHY_PAGE__?.requests ?? window.requests) => {
      const node = window.textIn(name), text = part ?? node.data;
      return { text, locales: ['en-US'], ...collector.evidenceFor(node, text, ['en-US'], requests) };
    };
  });
  await page.waitForFunction((names) => {
    const now = document.body.innerHTML;
    window.still = now === window.last && names.every((name) => window.textIn(name)) ? (window.still ?? 0) + 1 : 0;
    window.last = now;
    return window.still >= 3;
  }, texts, { timeout: allowed(10_000) });
  return page;
}

/** The same question on a page of `cases.jsx` with both versions. They have to answer alike. */
async function askBoth(name, texts, use = (page) => page.evaluate((all) => all.map((text) => window.ask(...[text].flat())), texts), data = {}, file = 'cases') {
  const answers = await Promise.all(Object.keys(REACTS).map(async (version) => {
    const page = await open(version, file, name, { data, texts: texts.map((text) => [text].flat()[0]) });
    try {
      const answer = await use(page);
      assert.deepEqual(page.errors, [], `React ${version}`);
      return answer;
    } finally {
      await page.close();
    }
  }));
  assert.deepEqual(answers[1], answers[0], 'React 18 and 19 give the same answer');
  return answers[0];
}
const counted = ({ evidence }) => evidence.filter(({ row, passed }) => row !== 'loose' && !passed);
const brief = ({ evidence }) => evidence.map(({ siblings, key, distance, row, passed, asProp }) => `${siblings.id}.${key} at ${distance}: ${passed ? 'passed ' : ''}${asProp ? 'asProp ' : ''}${row}`);

test('a list drawn in place: the row of the text is bound to its key, the other one is loose', async () => {
  const [one, two] = await askBoth('Inline', ['u1', 'u2']);
  assert.deepEqual(brief(one), ['u1.coins at 1: bound', 'u2.coins at 1: loose']);
  assert.deepEqual(brief(two), ['u2.coins at 1: bound', 'u1.coins at 1: loose']);
  assert.deepEqual(two.evidence[0], { from: 'react', requestId: null, key: 'coins', siblings: { id: 'u2', name: 'Bo', coins: 20 }, distance: 1, row: 'bound', passed: false, asProp: false, itemKey: null });
  assert.deepEqual([two.rowHints, two.rival, two.literal, two.cut], [['u2'], false, false, false]);
});
test('a server list with rows omitted by React: use the row words instead of the surviving loose matches', async () => {
  const [full, partial, same] = await askBoth('Inline', ['u2'], (page) => page.evaluate(() => {
    const item = document.querySelector('[data-t="u2"]'), first = { id: 'u1', name: 'Ada', coins: 20 };
    const ask = (last) => {
      const owner = { name: 'List', env: 'Server', props: { users: [first, last] } };
      if (!last) Object.defineProperty(owner.props.users, 1, { enumerable: true, get() { throw new Error('React omitted this row'); } });
      own(fiberOf(item), owner);
      own(fiberOf(item.closest('li')), owner);
      collector.beginSearch();
      return window.ask('u2');
    };
    const full = ask({ id: 'u2', name: 'Bo', coins: 20 }), partial = ask();
    item.closest('li').firstChild.data = 'Ada';
    return [full, partial, ask()];
  }));
  assert.equal(full.beside, undefined);
  assert.equal(full.evidence[0].row, 'bound');
  assert.deepEqual(partial.beside, [['Bo']]);
  const check = async (shown, second) => {
    const reads = ['Ada', second].flatMap((name, i) => {
      const key = { id: `u${i + 1}` };
      return Object.entries({ ...key, name, coins: 20 }).map(([column, value]) => ({ requestId: 'GET /list', table: 'users', key, column, value }));
    });
    const { ids, store } = await historyOf({ reads, data: {} }), { fed, older } = store.find('20', LOCALES, ids);
    const source = findSource(shown, fed, older, ids, store);
    return [source.kind, ...(source.reads ?? [source.read]).map((read) => read.cell.key.id)];
  };
  assert.deepEqual(await check(full, 'Bo'), ['strong', 'u2']);
  assert.deepEqual(await check(partial, 'Bo'), ['weak', 'u2']);
  assert.deepEqual(await check(same, 'Ada'), ['candidates', 'u1', 'u2']);
});

test('a row component gets the whole record: no array on the way', async () => {
  const [two] = await askBoth('Rows', ['u2']);
  assert.deepEqual(brief(two), ['u2.coins at 1: none', 'u2.coins at 2: bound', 'u1.coins at 2: loose']);
});
test('a layout that knows the signed-in user did not make the list in it', async () => {
  const [two] = await askBoth('InLayout', ['u2']);
  assert.deepEqual(brief(two), ['u2.coins at 1: bound', 'u1.coins at 1: loose']);
});
test('a row that got only the number: what it knows from its context is passed', async () => {
  const [two] = await askBoth('WithContext', ['u2']);
  assert.deepEqual(brief(two), ['u2.coins at 1: asProp none', 'u1.coins at 1: passed none', 'u2.coins at 2: bound', 'u1.coins at 2: loose']);
});
test('the number as a child is handed on like a prop', async () => {
  const [badge] = await askBoth('AsChild', ['badge']);
  assert.deepEqual(brief(badge), ['u1.coins at 1: passed none']);
});
test('a column called `children` is one like any other, but what React shows in a component or an element is no field', async () => {
  const rooms = [{ id: 'r1', guest: 'Ada', children: 3 }, { id: 'r2', guest: 'Bo', children: 20 }, { id: 'r3', guest: 'Cem', children: 'none' }], key = { id: 'r2' };
  const requests = [{ id: 'GET /api/rooms', method: 'GET', path: '/api/rooms', status: 200, clickId: null, label: null, json: rooms }];
  const [two, three, own, element, mixed] = await askBoth('Rooms', [['r2', '20', requests], ['r3', 'none', requests], ['own', '7', requests], ['element', '8', requests], ['mixed', '9', requests]], undefined, rooms);
  const said = ({ evidence }) => evidence.map((one) => [one.from, one.key, one.siblings, one.row]), record = (room) => ['react', 'json'].map((from) => [from, 'children', room, 'bound']);
  assert.deepEqual([two, three, own, element, mixed].map(said), [record(rooms[1]), record(rooms[2]), [['react', 'level', { level: 7 }, 'none']], [], []]);
  const { ids, store } = await historyOf({ reads: Object.entries(rooms[1]).map(([column, value]) => ({ requestId: 'GET /api/rooms', table: 'bookings', key, column, value })), data: { '/api/rooms': rooms } });
  const { fed, older } = store.find('20', LOCALES, ids), { kind, read } = findSource(two, fed, older, ids, store);
  assert.deepEqual([kind, read.cell.table, read.cell.column, read.cell.key], ['strong', 'bookings', 'children', key]);
});
test('props with the id of an order and the coins of its user: asProp', async () => {
  const [card] = await askBoth('Orders', ['u1']);
  assert.deepEqual(brief(card), ['u1.coins at 1: asProp none', 'u2.coins at 2: bound']);
});
test('a component that returns only the number is where the search starts', async () => {
  const [two] = await askBoth('BareText', ['u2']);
  assert.equal(brief(two)[0], 'u2.coins at 1: none');
  assert.deepEqual(counted(two).filter(({ distance }) => distance === 1).map(({ siblings }) => siblings.id), ['u2']);
  assert.deepEqual(two.rowHints, []);
  assert.deepEqual(brief((await askBoth('Consumer', ['mine']))[0]), ['u1.coins at 1: none']);
});
test('keys that only count the rows tie nothing: loose', async () => {
  const [two] = await askBoth('IndexKeys', ['u2']);
  assert.deepEqual(brief(two), ['u1.coins at 1: loose', 'u2.coins at 1: loose']);
  assert.deepEqual(two.rowHints, []);
});
test('orders and users with the same numbers: nobody knows what key 2 means', async () => {
  const [two, three] = await askBoth('SameNumbers', ['2', '3']);
  assert.deepEqual(counted(two), []);
  assert.deepEqual(brief(three)[0], '3.coins at 1: bound');
});
test('lists in lists: the keys fit in their order', async () => {
  const [line] = await askBoth('Nested', ['1-2']);
  assert.deepEqual(brief(line), ['2.quantity at 1: bound', '1.quantity at 1: loose']);
  assert.deepEqual(line.rowHints, ['2', '1']);
});

for (const [what, page, rivals, others] of [
  ['the length of a list', 'Length', ['length'], ['other']],
  ['a state of its own', 'Page', ['page'], ['other']],
  ['the number of the row, from 0 or from 1', 'Numbered', ['from-1-u3', 'u3', 'from-0-u5', 'u5'], ['u1', 'u4']],
  ['another field of the row', 'Basket', ['sum-1'], ['sum-2']],
  ['a key above the text', 'Sizes', ['20'], []],
  ['a lone state or context further in', 'Product', ['quantity', 'step', 'digits'], ['price', 'stock']],
  ['nothing else', 'OwnBalance', [], ['mine']],
]) test(`rival: ${what} is the same number`, async () => {
  const answers = await askBoth(page, [...rivals, ...others]);
  assert.deepEqual(answers.map(({ rival }) => rival), [...rivals.map(() => true), ...others.map(() => false)]);
  assert.ok(answers.every(({ evidence }) => evidence.length), 'a record carries the number too');
});
test('literal: React got a string of digits, not a number', async () => {
  const names = [['written', '20'], ['number', '20'], ['string'], ['value'], ['beside', '20'], ['words', '20']];
  const answers = await askBoth('Buttons', names);
  assert.deepEqual(Object.fromEntries(answers.map(({ literal }, i) => [names[i][0], literal])), { written: true, number: false, string: true, value: false, beside: true, words: true });
});

test('sentence: the number stands among words that React got as one text', async () => {
  const expected = { due: true, turkish: true, made: true, unit: false, alone: false, name: false, short: false, own: false }, names = Object.keys(expected).map((name) => [name, '30']);
  const answers = await askBoth('Sentences', [...names, ['money', '€30']]);
  assert.deepEqual(Object.fromEntries(answers.map(({ sentence }, i) => [[...names, ['money']][i][0], sentence])), { ...expected, money: false });
});

test('Buy three times: each time the evidence is that of the number on screen', async () => {
  const screens = await askBoth('Shop', ['coins'], async (page) => {
    const seen = [await page.evaluate(() => window.ask('coins'))];
    for (const coins of ['40', '30', '20']) {
      await page.click('button');
      await page.waitForFunction((text) => window.textIn('coins').data === text, coins);
      seen.push(await page.evaluate(() => window.ask('coins')));
    }
    return seen;
  });
  assert.deepEqual(screens.map((shown) => [shown.text, counted(shown).map(({ siblings }) => siblings)]),
    ['50', '40', '30', '20'].map((text) => [text, [{ id: 'u1', coins: Number(text) }]]));
});
test('the search stops at the first component that does not hold the value, and after 12', async () => {
  assert.deepEqual((await askBoth('Stops', ['doubled']))[0].evidence, []);
  assert.deepEqual(brief((await askBoth('Near', ['coins']))[0]).at(-1), 'u1.coins at 12: none');
  const [far] = await askBoth('Far', ['coins']);
  assert.deepEqual([far.evidence.length, far.evidence.every(({ asProp }) => asProp), far.evidence.at(-1).distance], [12, true, 12]);
});
test('class state and refs are read, effects are not', async () => {
  assert.deepEqual(brief((await askBoth('Wallet', ['mine']))[0]), ['u1.coins at 1: none']);
  assert.deepEqual(brief((await askBoth('Hooks', ['ref']))[0]), ['u2.coins at 1: none']);
});
test('a memo is its value: neither the pair it is kept in nor what it depends on is a list of the page', async () => {
  const counts = await askBoth('Memo', ['level', 'lives']);
  assert.deepEqual(counts.map(({ rival, ...shown }) => [rival, ...brief(shown)]), [[false, 'u1.level at 1: none'], [false, 'u1.lives at 1: none']]);
  const [total, two, later] = await askBoth('MemoRows', ['total', 'u2', 'later u2']);
  assert.deepEqual([total, two].map(brief), [['s1.total at 1: none'], ['u2.coins at 1: bound', 'u1.coins at 1: loose']]);
  // A deferred list has no queue either, but it is no such pair. The component around it holds the same rows.
  assert.deepEqual(brief(later), ['u2.coins at 1: bound', 'u2.coins at 2: bound', 'u1.coins at 1: loose', 'u1.coins at 2: loose']);
});
test('a long text beside the value is not sent with it', async () => {
  const siblings = { id: 'p1', views: 20, title: 't'.repeat(200) };
  assert.deepEqual((await askBoth('Post', ['views', 'body'])).map(({ evidence }) => evidence.map(({ key, siblings }) => ({ key, siblings }))), [[{ key: 'views', siblings }], [{ key: 'body', siblings }]]);
});
test('a window of another origin lets nobody look into it: all around it is read', async () => {
  for (const version of Object.keys(REACTS)) {
    const page = await open(version, 'cases', 'Popup', { texts: ['mine'], answer: () => assert.fail('no request') });
    try {
      assert.deepEqual([brief(await page.evaluate(() => window.ask('mine'))), page.errors], [['u1.coins at 1: none', 'u1.coins at 2: none'], []], `React ${version}`);
    } finally {
      await page.close();
    }
  }
});
test('only plain objects are entered and no getter runs', async () => {
  const [seen, touched] = await askBoth('Untouched', ['mine'], async (page) => [await page.evaluate(() => { window.touched.length = 0; return window.ask('mine'); }), await page.evaluate(() => window.touched)]);
  assert.deepEqual(brief(seen), ['u1.coins at 1: none']);
  assert.deepEqual(touched, []);
});
test('dates become ISO text and bigints text, long texts stay out', async () => {
  const [big, at, ok] = await askBoth('Kinds', ['big', 'at', 'ok']);
  const siblings = { id: '12', at: '2026-12-27T09:00:00.000Z', big: '9007199254740993', none: null, ok: true };
  assert.deepEqual([big, at, ok].map(({ evidence }) => evidence.map(({ key, siblings }) => ({ key, siblings }))), ['big', 'at', 'ok'].map((key) => [{ key, siblings }]));
});
test('a field deep in a document: the objects around it, from the inside out, and what they call themselves', async () => {
  const around = (await askBoth('InGuild', ['prefix', 'text', 'log', 'i2'])).map(({ evidence }) => evidence.map(({ key, outer, row, distance }) => [key, outer?.map((one) => `${one.key} ${one.id}`).join(', '), row, distance]));
  assert.deepEqual(around, [[['prefix', 'settings g1, guild null', 'none', 1]], [['text', 'welcome null, settings g1, guild null', 'none', 1]], [['text', 'logs g1, guild null', 'loose', 1]],
    [['count', undefined, 'none', 1], ['count', 'items g1, guild null', 'bound', 2]]]);
});
test('an array with four billion holes does not hold up the page', { timeout: allowed(20_000) }, async () => {
  assert.deepEqual(brief((await askBoth('Holes', ['mine']))[0]), ['u1.coins at 1: loose', 'u2.coins at 1: loose']);
});
test('row hints: every key above the text from the inside out, without those that count', async () => {
  assert.deepEqual((await askBoth('Keyed', ['b']))[0].rowHints, ['b', 'outer']);
});

test('the limit of 100,000 objects: the answer says that the search was cut', async () => {
  const [many, again] = await askBoth('Many', [['many'], ['many']]);
  assert.deepEqual([many.cut, again.cut], [true, true]);
  assert.ok(many.evidence.length <= 40, `${many.evidence.length} objects are sent`);
});
test('deeper than six objects counts as cut only if the value is down there', async () => {
  const [coins, gems] = await askBoth('Deep', ['coins', 'gems']);
  assert.deepEqual([coins, gems].map((shown) => [shown.evidence.map(({ siblings }) => siblings.id), shown.cut]), [[['near'], true], [['near'], false]]);
});

test('a long list that every row gets: found once per component, with its row, its length and no cut', async () => {
  const [row, length] = await askBoth('Handed', ['u35', 'length']);
  assert.deepEqual(brief(row), ['u35.coins at 1: none', 'u35.coins at 1: bound', 'u35.coins at 2: bound', 'u5.coins at 1: loose', 'u5.coins at 2: loose']);
  assert.deepEqual([row.rival, row.cut, brief(length), length.rival], [false, false, ['u0.coins at 1: loose'], true]);
});

test('answers: the same rule for the row, only the newest one to the same question', async () => {
  const answer = (id, method, path, json) => ({ id, method, path, status: 200, clickId: null, label: null, json });
  const list = [{ id: 'u1', coins: 20 }, { id: 'u2', coins: 20 }];
  const requests = [answer('page', 'GET', '/', null), answer('old', 'GET', '/api/users', [{ id: 'u2', coins: 20, old: true }]), answer('new', 'GET', '/api/users', list),
    answer('one', 'POST', '/api/users', { user: { id: 'u2', coins: 20 } }), answer(null, 'GET', '/api/none', [{ id: 'u2', coins: 20 }])];
  const [two] = await askBoth('Inline', [['u2', '20', requests]]);
  assert.deepEqual(two.evidence.filter(({ from }) => from === 'json').map(({ requestId, siblings, distance, row, passed, asProp }) => [requestId, siblings.id, distance, row, passed, asProp]),
    [['one', 'u2', 99, 'none', false, false], ['new', 'u2', 99, 'bound', false, false], ['new', 'u1', 99, 'loose', false, false]]);
});
const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
for (const [how, ask] of [
  ['another query', (id) => [`/api/coins?id=${id}`]],
  ['another text', (id) => ['/api/rpc', post({ id })]],
  ['GraphQL', (id) => ['/graphql', post({ query: 'query Coins { user { id coins } }', variables: { id } })]],
  ['another path', (id) => [`/api/coins/${id}`]],
]) test(`answers: two questions to one address, ${how}: both users have 20 coins, so both are offered`, async () => {
  const user = (address, body) => Number(body?.id ?? body?.variables.id ?? address.at(-1));
  const answer = (address, body) => ({ id: `request ${user(address, body)}`, json: address === '/graphql' ? { data: { user: { id: user(address, body), coins: 20 } } } : { id: user(address, body), coins: 20 } });
  const reads = [1, 2].flatMap((id) => [['id', id], ['coins', 20]].map(([column, value]) => ({ requestId: `request ${id}`, table: 'users', key: { id: String(id) }, column, value })));
  // The reads of a row share their key.
  for (const [i, one] of reads.entries()) if (i % 2) one.key = reads[i - 1].key;
  const { ids, store } = await historyOf({ reads, data: {} }), page = await open('19', 'cases', 'AskedTwice', { data: [ask(1), ask(2)], texts: ['ask 0', 'ask 1'], answer });
  try {
    for (const name of ['ask 0', 'ask 1']) {
      const shown = await page.evaluate((text) => window.ask(text), name), { fed, older } = store.find(shown.text, LOCALES, ids), source = findSource(shown, fed, older, ids, store);
      assert.deepEqual([shown.evidence.map(({ requestId }) => requestId).sort(), source.kind], [['request 1', 'request 2'], 'candidates'], name);
    }
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});
for (const [how, ask] of [['a text', (table) => ['/api/rpc', post({ table, id: 1 })]], ['a query', (table) => [`/api/row?table=${table}&id=1`]], ['a number', (table) => [`/api/row?table=${table.length}&id=1`]]]) test(`answers: record 1 of two tables from one address, asked for with ${how}: both are offered`, async () => {
  const tables = ['users', 'team'], tableOf = (address, body) => tables.find((table) => [table, String(table.length)].includes(body?.table ?? /table=(\w+)/.exec(address)[1]));
  const reads = tables.flatMap((table) => { const key = { id: '1' }; return [['id', 1], ['coins', 20]].map(([column, value]) => ({ requestId: `request ${table}`, table, key, column, value })); });
  const { ids, store } = await historyOf({ reads, data: {} });
  const page = await open('19', 'cases', 'AskedTwice', { data: tables.map(ask), texts: ['ask 0', 'ask 1'], answer: (address, body) => ({ id: `request ${tableOf(address, body)}`, json: { id: 1, coins: 20 } }) });
  try {
    for (const name of ['ask 0', 'ask 1']) {
      const shown = await page.evaluate((text) => window.ask(text), name), { fed, older } = store.find(shown.text, LOCALES, ids);
      assert.deepEqual([shown.evidence.map(({ requestId }) => requestId).sort(), findSource(shown, fed, older, ids, store).kind], [['request team', 'request users'], 'candidates'], name);
    }
  } finally {
    await page.close();
  }
});
/** 22 users, of whom the first and the last one have 500 coins, and every row asks for its own. */
const LOG = Array.from({ length: 200 }, (_, i) => ({ at: 1_000 + i }));
const OWN = Array.from({ length: 22 }, (_, i) => [`/api/balance?user=${i + 1}`]), coinsOf = (user) => (user === 1 || user === 22 ? 500 : 100 + user);
for (const [what, json, evidence, cut, kind] of [
  ['small answers: all are read, and both users with 500 coins are offered', (user) => ({ coins: coinsOf(user) }), ['request 1', 'request 22'], false, 'candidates'],
  ['big ones: only the 20 newest are read, and the page says so', (user) => ({ coins: coinsOf(user), log: LOG }), ['request 22'], true, 'candidates'],
]) test(`answers: 22 rows that each ask for their own, ${what}`, async () => {
  const user = (address) => Number(address.split('=')[1]);
  const reads = OWN.flatMap(([address]) => { const key = { id: String(user(address)) }; return [['id', user(address)], ['coins', coinsOf(user(address))]].map(([column, value]) => ({ requestId: `request ${user(address)}`, table: 'users', key, column, value })); });
  const { ids, store } = await historyOf({ reads, data: {} });
  const page = await open('19', 'cases', 'AskedTwice', { data: OWN, texts: OWN.map((_, i) => `ask ${i}`), answer: (address) => ({ id: `request ${user(address)}`, json: json(user(address)) }) });
  try {
    for (const name of ['ask 0', 'ask 21']) {
      const shown = await page.evaluate((text) => window.ask(text), name), { fed, older } = store.find(shown.text, LOCALES, ids);
      assert.deepEqual([shown.text, shown.evidence.map(({ requestId }) => requestId).sort(), shown.cut], ['500', evidence, cut], name);
      assert.equal(findSource(shown, fed, older, ids, store).kind, kind, name);
    }
    assert.equal((await page.evaluate(() => window.ask('ask 1'))).cut, false, 'no other answer has the coins of user 2');
  } finally {
    await page.close();
  }
});
const PINGS = [Array(300).fill('/api/ping?user=0')], small = (user, sent) => ({ json: user ? { coins: sent === 1 ? 500 : 600 } : { ok: true } });
const HUGE = { coins: 500, log: 'x'.repeat(2_000_000) }, POLLS = Array(11).fill('/api/log?part=2');
const withLogs = (user, sent) => ({ json: user === 2 ? { log: HUGE.log.slice(100_000) } : { coins: sent === 1 ? 500 : 600 } });
/** User 1 has 500 coins and product 9 costs 500. The page keeps only the numbers, and the answer about the product was read. `newer`: what the page asks for before that. */
for (const [what, addresses, balance, cut, kind, newer = []] of [
  ['one of 22 big ones to another address', OWN, (user) => ({ json: { coins: user === 1 ? 500 : 600, log: LOG } }), true, 'weak'],
  ['too big', [['/api/balance?user=1']], () => ({ json: HUGE }), true, 'weak'],
  ['too big, with XMLHttpRequest', [['/api/balance?user=1', { xhr: true }]], () => ({ json: HUGE }), true, 'weak'],
  ['too slow', [['/api/balance?user=1']], () => ({ json: { coins: 500 }, slow: true }), true, 'weak'],
  ['too big, but a newer one to the same question was read', [['/api/balance?user=1'], ['/api/balance?user=1']], (user, sent) => ({ json: sent === 1 ? HUGE : { coins: 600 } }), false, 'strong'],
  ['too big, but from a server without the tool', [['/api/balance?user=1']], () => ({ id: null, json: HUGE }), false, 'strong'],
  ['let go for 20 MB of newer ones', [['/api/balance?user=1']], withLogs, true, 'weak', POLLS],
  ['let go for 20 MB of newer ones, but asked for again', [['/api/balance?user=1']], withLogs, false, 'strong', [...POLLS, '/api/balance?user=1']],
  ['older than 300 others', [['/api/balance?user=1']], small, true, 'weak', PINGS],
  ['older than 300 others, but asked for again', [['/api/balance?user=1']], small, false, 'strong', [...PINGS, '/api/balance?user=1']],
  ['older than 300 others, but from a server without the tool', [['/api/balance?user=1']], (user, sent) => ({ ...small(user, sent), ...(user && { id: null }) }), false, 'strong', PINGS],
  ['older than 300 others that came in before it', [['/api/balance?user=1']], (user, sent) => ({ ...small(user, sent), late: user === 1 }), true, 'weak', PINGS],
]) test(`answers: the one with the shown value is not there, ${what}: ${kind}`, async () => {
  let sent = 0;
  const bag = { id: 9, price: 500, coins: 3 }, key = { id: '9' };
  const { ids, store } = await historyOf({ reads: Object.entries(bag).map(([column, value]) => ({ requestId: 'GET /api/bag', table: 'products', key, column, value })), data: {} });
  const isLate = what.endsWith('came in before it');
  const page = await open('19', 'cases', 'AskedTwice', { data: addresses, texts: isLate ? [] : addresses.map((_, i) => `ask ${i}`),
    answer: (address) => (address === '/api/bag' ? { id: 'GET /api/bag', json: bag } : { id: `GET ${address}`, ...balance(Number(address.split('=')[1]), ++sent) }) });
  try {
    // One after the other, so that their age is certain; those in a list at once. The tool gives each a second to come in, here a minute: the machine may be busy.
    await page.evaluate(async (all) => {
      const { setTimeout } = window;
      window.setTimeout = (step, ms) => setTimeout(step, ms * 60);
      for (const group of all) await Promise.all([group].flat().map(async (address) => (await fetch(address)).text()));
    }, [...newer, '/api/bag']);
    if (isLate) await page.waitForFunction(() => window.textIn('ask 0')?.data === '500');
    await page.waitForFunction(() => window.__BUT_WHY_PAGE__.requests.at(-1).json);
    const shown = await page.evaluate(() => window.ask('ask 0')), { fed, older } = store.find(shown.text, LOCALES, ids);
    assert.deepEqual([shown.text, shown.evidence.map(({ requestId, key: field }) => `${requestId} ${field}`), shown.cut], ['500', ['GET /api/bag price'], cut]);
    assert.equal(findSource(shown, fed, older, ids, store).kind, kind);
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});
test('answers: of the same question and of the same record only the newest', async () => {
  let sent = 0;
  const evidenceOf = async (data, more = {}, name = 'AskedTwice') => {
    sent = 0;
    const page = await open('19', 'cases', name, { data, texts: data.map((_, i) => `ask ${i}`), answer: () => ({ id: `request ${++sent}`, json: { id: 1, coins: 20, ...more } }) });
    try {
      return await page.evaluate(() => { const { evidence, cut } = window.ask('ask 0'); return { of: evidence.map(({ from, requestId }) => requestId ?? from), cut, all: window.__BUT_WHY_PAGE__.requests.filter(({ json }) => json).map(({ id }) => id) }; });
    } finally {
      await page.close();
    }
  };
  const same = await evidenceOf([['/api/me'], ['/api/me'], ['/api/me']]);
  assert.deepEqual([same.of, same.cut, same.all.length], [[same.all.at(-1)], false, 3]);
  const polls = Array.from({ length: 60 }, (_, i) => [`/api/me?t=${1_766_861_234_567 + 5_000 * i}`]), small = await evidenceOf(polls);
  assert.deepEqual([small.of, small.cut, small.all.length], [[small.all.at(-1)], false, 60]);
  // Answers were left out. Where React has the record itself, they could not say anything new.
  const big = await evidenceOf(polls, { log: LOG }), whole = await evidenceOf(polls, { log: LOG }, 'AskedWhole');
  assert.deepEqual([big.of, big.cut], [[big.all.at(-1)], true]);
  assert.deepEqual([whole.of, whole.cut], [['react', whole.all.at(-1)], false]);
});
// ---- A number of the page's own beside a record that has the same one
for (const [name, text, kind, rival] of [
  // Two things in the cart are not product 2: only its id has the number, and nothing on the page shows that id.
  ['InState', '2', 'computed', true], ['InStore', '2', 'computed', true], ['InContext', '2', 'computed', true], ['HandedOn', '2', 'computed', false], ['AsChild', '2', 'computed', true],
  ['InAtom', '2', 'computed', true], ['InLaterAtom', '2', 'computed', true], ['InNewAtom', '2', 'computed', false],
  // Nothing tells a number that the page copied from the answer from one of its own. It costs only the numbers from 0 to 9.
  ['InStock', '3', 'weak', true], ['Stock', '3', 'weak', true], ['Price', '30', 'strong', false],
]) test(`a lone number: ${name}, ${kind} on product 2`, async () => {
  const product = { id: 2, name: 'Lamp', price: 30, stock: 3 }, key = { id: '2' };
  const { ids, store } = await historyOf({ reads: Object.entries(product).map(([column, value]) => ({ requestId: 'GET /api/product', table: 'products', key, column, value })), data: { '/api/product': product } });
  await Promise.all(Object.keys(REACTS).map(async (version) => {
    const page = await open(version, 'counts', name, { data: { '/api/product': product }, texts: ['count'] });
    try {
      const shown = await page.evaluate(() => window.ask('count')), { fed, older } = store.find(shown.text, LOCALES, ids);
      assert.deepEqual([shown.text, shown.rival, findSource(shown, fed, older, ids, store).kind], [text, rival, kind], `React ${version}`);
      assert.deepEqual(page.errors, []);
    } finally {
      await page.close();
    }
  }));
});
test('an object in a Jotai atom: a state like any other, no element of a list', async () => {
  assert.deepEqual(brief((await askBoth('UserAtom', ['coins'], undefined, {}, 'counts'))[0]), ['u1.coins at 1: none']);
});
test('a revoked proxy in a state, a ref, a memo, a context, an object or a list says nothing and stops nothing', async () => {
  assert.deepEqual(brief((await askBoth('Revoked', ['coins'], undefined, {}, 'counts'))[0]), ['u1.coins at 1: none']);
});
// ---- The key that tells a component from its neighbours
const USER = { id: 'u1', name: 'Ada', coins: 20 };
/** What the collector says about a text on a page that got the user from the database. */
async function onUser(shown) {
  const key = { id: 'u1' }, { ids, store } = await historyOf({ reads: Object.entries(USER).map(([column, value]) => ({ requestId: 'GET /api/me', table: 'users', key, column, value })), data: { '/api/me': USER } });
  const { fed, older } = store.find(shown.text, LOCALES, ids), { kind, read } = findSource(shown, fed, older, ids, store);
  return [kind, read.cell.table, read.cell.column, read.cell.key.id].join(' ');
}
for (const [asked, pages] of Object.entries({ 'Small pack': [
  ['Own', 'small', 'weak'], ['Around', 'small', 'weak'], ['Fragments', 'small', 'weak'], ['KitFragments', 'small', 'weak'], ['Cloned', 'small', 'weak'], ['Wrapped', 'small', 'weak'], ['Listed', 'small', 'weak'], ['One', 'small', 'weak'],
  ['Grouped', 'starter', 'weak'], ['InBoxes', 'small', 'weak'], ['NewKeys', 'small', 'weak'], ['TwoKits', 'small', 'weak'], ['Numbers', '2', 'weak'], ['KitNumbers', '2', 'weak'],
  ['Chosen', 'small', 'weak'], ['Dialog', 'small', 'weak'], ['Waiting', 'small', 'weak'], ['LoneFragment', 'small', 'weak'], ['BareFragment', 'small', 'weak'], ['FragmentInBox', 'small', 'weak'], ['FragmentInKit', 'small', 'weak'], ['FragmentWaiting', 'small', 'weak'], ['GlobalId', 'gid://shop/Pack/small', 'weak'], ['Encoded', 'UGFjazpzbWFsbA==', 'weak'], ['OneLink', '/small', 'weak'],
  ['Items', 'small', 'weak'], ['ItemNumbers', '4', 'weak'], ['Names', 'small', 'weak'],
  ['Places', null, 'strong'], ['ItemPlaces', null, 'strong'], ['Unnamed', null, 'strong'],
], stat: [
  // The right cell, but a key like this could be the name of a thing just as well.
  ['Panel', 'wallet', 'weak'], ['Beside', 'wallet', 'weak'], ['Panels', 'wallet', 'weak'],
  ['Alone', null, 'strong'], ['KeyOfKit', null, 'strong'], ['Transition', null, 'strong'], ['Question', null, 'strong'], ['Cells', null, 'strong'], ['KitPlaces', null, 'strong'], ['BoxPlaces', null, 'strong'], ['CellPlaces', null, 'strong'],
  ['Lines', null, 'strong'], ['NewPlaces', null, 'strong'], ['BoxTransition', null, 'strong'], ['Record', undefined, 'strong'],
] })) for (const [name, itemKey, kind] of pages) test(`itemKey: ${name}, ${kind} on the coins of the user`, async () => {
  await Promise.all(Object.keys(REACTS).map(async (version) => {
    const page = await open(version, 'items', name, { data: { '/api/me': USER }, texts: [asked] });
    try {
      const shown = await page.evaluate((text) => window.ask(text), asked);
      assert.deepEqual([shown.text, shown.evidence.find(({ asProp }) => asProp)?.itemKey], ['20', itemKey], `React ${version}`);
      assert.ok(shown.evidence.every((one) => one.asProp || one.itemKey === null), 'null for everything else');
      assert.equal(await onUser(shown), `${kind} users coins u1`, `React ${version}`);
      assert.deepEqual(page.errors, []);
    } finally {
      await page.close();
    }
  }));
});
test('itemKey of a component that ran on the server: its own key unless that is a number, else one that its owner wrote around it', async () => {
  const keys = await askBoth('Inline', ['u2'], (page) => page.evaluate(() => {
    const element = document.querySelector('[data-t="u2"]'), item = element.closest('li'), list = { name: 'List', env: 'Server', key: null, owner: null, props: {} };
    return [['small', null], ['.$small', null], ['1', null], [null, null], [null, list], ['1', list], ['.0', list]].map(([key, around]) => {
      own(fiberOf(element), { name: 'Price', env: 'Server', key, owner: list, props: { amount: 20 } });
      own(fiberOf(item), around);
      collector.beginSearch();
      return window.ask('u2').evidence.find(({ asProp }) => asProp).itemKey;
    });
  }));
  assert.deepEqual(keys, ['small', 'small', null, null, 'u2', 'u2', 'u2']);
});
for (const [what, keys, itemKey, kind, around] of [
  ['ids', [2, 4, 9], '9', 'weak'], ['ids, in the cells of a kit', [2, 4, 9], '9', 'weak', { inCells: true }],
  ['places', [0, 1, 2], null, 'strong'], ['places from 1', [1, 2, 3], null, 'strong'], ['places, in the cells of a kit', [0, 1, 2], null, 'strong', { inCells: true }],
  // The keys of what is around the whole page are not about one figure on it.
  ['places, the page in the tabs of its layout', [0, 1, 2], null, 'strong', { inTabs: true }],
]) test(`itemKey of a component that ran on the server, numbers as keys: ${what}, ${kind}`, async () => {
  const [shown] = await askBoth('Served', ['stat'], (page) => page.evaluate(([key, me]) => {
    const page = { name: 'Page', env: 'Server', key: null, owner: null, props: { me } }, stat = { name: 'Stat', env: 'Server', key, owner: page, props: { value: 20 } };
    const text = document.querySelector('[data-t="stat"]');
    let kit = fiberOf(text.closest('p'));
    own(fiberOf(text), stat);
    own(kit, stat);
    while (typeof kit.type !== 'function') kit = kit.return;
    own(kit, page);
    return [window.ask('stat')];
  }, [String(keys[2]), USER]), { keys, ...around }, 'items');
  assert.deepEqual([shown.evidence.find(({ asProp }) => asProp).itemKey, await onUser(shown)], [itemKey, `${kind} users coins u1`]);
});
// ---- What the page holds by now in place of the shown value
const order = (id, status) => ({ id, status, customer: { 12: 'Ali', 13: 'Bora', 14: 'Can' }[id] }), PAIR = [order(12, 'pending'), order(13, 'shipped')];
for (const [name, asked, held, orders = PAIR, now = 'shipped'] of [
  ['Tabs', 'tab-pending', ['shipped']],
  ['Select', 'heading', ['shipped']],
  ['OrderView', 'map-pending', ['shipped']],
  ['OrderButtons', 'written', ['shipped']],
  ['Parent', 'map-pending', ['shipped']],
  ['Rating', 'n-30', [40], [], '40'],
  ['List', 'row-12', [], [...PAIR, order(14, 'pending')]],
  ['ListByPlace', 'row-12', [], [...PAIR, order(14, 'pending')]],
  ['Board', 'row-12', [], [...PAIR, order(14, 'pending')]],
  ['Copies', 'row-12', []],
  ['Selected', 'selected', []],
  ['Filtered', 'row-12', [], [...PAIR, order(14, 'pending')]],
  ['Bulk', 'row-12', [], [...PAIR, order(14, 'pending')]],
  ['Notes', 'written', ['shipped', ...Array.from({ length: 19 }, (_, i) => `note ${i + 1}`)]],
]) test(`held: ${name}, ${held.length ? `the page has ${held.length > 1 ? 'at most 20 short values' : held} by now` : 'another place has the new value, but the text is still the old one'}`, async () => {
  const answer = (address, body) => {
    const [, , kind, id] = address.split('/');
    return { id: `${body ? 'PUT' : 'GET'} ${address}`, json: kind === 'reviews' ? { id: 7, ...body } : id ? order(Number(id), body?.status ?? 'pending') : orders };
  };
  await Promise.all(Object.keys(REACTS).map(async (version) => {
    const page = await open(version, 'held', name, { data: { order: order(12, 'pending'), orders, review: { id: 7, rating: 30 } }, texts: ['act', ...(name === 'Select' ? [] : [asked])], answer });
    try {
      await page.click('[data-t="act"]');
      await page.waitForSelector(`[data-now="${now}"]`);
      const shown = await page.evaluate((text) => window.ask(text), asked);
      assert.deepEqual([shown.text, shown.held], [name === 'Rating' ? '30' : 'pending', held], `React ${version}`);
      assert.deepEqual(page.errors, []);
    } finally {
      await page.close();
    }
  }));
});
test('a text that React did not make: only the answers know it', async () => {
  const [plain] = await askBoth('Inline', ['u2'], (page) => page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<p><b data-t="plain">20</b></p>');
    return [window.ask('plain', '20', [{ id: 'r', method: 'GET', path: '/api/me', status: 200, clickId: null, label: null, json: { id: 'u1', coins: 20 } }])];
  }));
  assert.deepEqual(plain, { text: '20', locales: LOCALES, rowHints: [], rival: false, literal: false, sentence: false, cut: false, origin: 'server', held: [], single: false,
    evidence: [{ from: 'json', requestId: 'r', key: 'coins', siblings: { id: 'u1', coins: 20 }, distance: 99, row: 'none', passed: false, asProp: false, itemKey: null }] });
});
test('a text that React did not make: what no other row of its list says', async () => {
  const button = '<button>Buy</button>', long = 'x'.repeat(201), words = Array.from({ length: 31 }, (_, i) => `<i>word${i} a</i>`).join('');
  const pages = [
    ['<table><tr><td>Bowl</td><td>9</td><td data-t="x">5</td><td>Buy</td></tr><tr><td>Vase</td><td>35</td><td>5</td><td>Buy</td></tr></table>', [['Bowl']]],
    [`<ul><li><b>Bowl</b> <span>Stock <i data-t="x">5</i></span> ${button}</li><li><b>Vase</b> <span>Stock <i>5</i></span> ${button}</li></ul>`, [['Bowl']]],
    ['<ul><li data-t="x">Bowl:\n   5 left</li><li>Vase: 5 left</li></ul>', [['Bowl: 5 left']]],
    ['<div><article><h2>Bowl</h2><p>Price <b>9</b></p><p>Stock <b data-t="x">5</b></p></article><article><h2>Vase</h2><p>Price <b>35</b></p><p>Stock <b>5</b></p></article></div>', [['Stock'], ['Bowl']]],
    // What another row in or beside this one says is not about this text.
    ['<div><section><p data-t="x">5 results</p><ul><li>Bowl 5</li></ul></section><section><h2>Help</h2></section></div>', [['5 results']]],
    ['<div><section><p>Shelf</p><ul><li>Bowl <b data-t="x">5</b></li><li>Vase <b>5</b></li></ul></section><section><p>Help</p></section></div>', [['Bowl'], ['Shelf']]],
    ['<table><tr><td>Bowl</td><td data-t="x">5</td></tr></table>', undefined], ['<p>Coins <b data-t="x">5</b></p>', undefined], [`<ul><li>${long} <b data-t="x">5</b></li><li>Vase 5</li></ul>`, undefined],
    ['<ul><li>Bowl <b data-t="x">5</b></li><li>Bowl <b>5</b></li></ul>', undefined], [`<ul><li>${words} <b data-t="x">5</b></li><li>Vase 5</li></ul>`, undefined],
  ];
  const [found, ofReact] = await askBoth('Inline', ['u2'], (page) => page.evaluate((all) => {
    const place = document.body.appendChild(document.createElement('main')), { beside: ofReact } = window.ask('u2');
    return [all.map((html) => {
      place.innerHTML = html;
      collector.beginSearch();
      return window.ask('x', '5', []).beside;
    }), ofReact ?? null];
  }, pages.map(([html]) => html)));
  assert.deepEqual(found.map((lists, i) => [pages[i][0], lists ?? undefined]), pages);
  assert.equal(ofReact, null, 'its objects say more');
});

test('a text that React did not make: what the page calls a single digit', async () => {
  const pages = [
    ['<p>Level <b data-t="x">5</b></p>', ['Level']], ['<p>Cart <b data-t="x" id="cart-count" class="badge level">5</b></p>', ['Cart', 'cart-count', 'badge', 'level']],
    ['<table><tr><th>Name</th><th>Level</th></tr><tr><td>Mira</td><td data-t="x">5</td></tr></table>', ['Level']], ['<p>Coins <b data-t="x">55</b></p>', undefined],
  ];
  const found = await askBoth('Inline', ['u2'], (page) => page.evaluate((all) => {
    const place = document.body.appendChild(document.createElement('main'));
    return all.map((html) => {
      place.innerHTML = html;
      collector.beginSearch();
      return window.ask('x', undefined, []).called;
    });
  }, pages.map(([html]) => html)));
  assert.deepEqual(found.map((called, i) => [pages[i][0], called ?? undefined]), pages);
});

test('a text that React did not make: all that its row says, without what nobody sees', async () => {
  const deep = (inside) => '<div>'.repeat(300) + inside + '</div>'.repeat(300);
  const pages = [
    ['<ul><li>Fix <i>Ali</i> <b data-t="x">5</b> <i>Veli</i></li><li>Doc <i>Ali</i> <b>5</b> <i>Can</i></li></ul>', [['Fix', 'Veli']], [['Fix', 'Ali', '5', 'Veli']]],
    ['<ul><li>Bowl <i hidden>Vase</i> <i style="visibility:hidden">Mug</i> <b data-t="x">5</b></li><li>Cap 5</li></ul>', [['Bowl']], [['Bowl', '5']]],
    ['<ul><li><i hidden>Bowl</i><i>Bowl</i> <b data-t="x">5</b></li><li>Cap 5</li></ul>', [['Bowl']], [['Bowl', '5']]],
    ['<ul><li>Bowl <b data-t="x">5</b><select><option>Vase</option></select></li><li>Cap 5</li></ul>', [['Bowl']], [['Bowl', '5']]],
    [deep('<p>Bowl <b data-t="x">5</b></p><p>Vase 5</p>'), [['Bowl']], [['Bowl', '5']]],
    // The other rows are read to their end, however long they are.
    [`<ul><li>Bowl <b data-t="x">5</b></li><li>${'<i>a b</i>'.repeat(150)}<i>Bowl</i></li></ul>`],
  ];
  const found = await askBoth('Inline', ['u2'], (page) => page.evaluate((all) => {
    const place = document.body.appendChild(document.createElement('main'));
    return all.map((html) => {
      place.innerHTML = html;
      collector.beginSearch();
      const { beside, row } = window.ask('x', '5', []);
      return [html, beside, row];
    });
  }, pages.map(([html]) => html)));
  assert.deepEqual(found.map((one) => one.filter((part) => part != null)), pages);
});
test('a component that ran on the server: its props and those of its owner', async () => {
  const [row] = await askBoth('Inline', ['u2'], (page) => page.evaluate(() => {
    const element = document.querySelector('[data-t="u2"]'), fiber = element[Object.keys(element).find((name) => name.startsWith('__reactFiber$'))];
    const users = [{ id: 'u1', coins: 20 }, { id: 'u2', coins: 20 }];
    const list = { name: 'List', env: 'Server', owner: null, props: { users } };
    for (const copy of [fiber, fiber.alternate]) if (copy) copy._debugOwner = { name: 'Row', env: 'Server', owner: list, props: { user: users[1] } };
    return [window.ask('u2')];
  }));
  assert.deepEqual(brief(row), ['u2.coins at 1: none', 'u2.coins at 2: bound', 'u1.coins at 2: loose']);
});
test('what was read does not outlive the task: a later question sees the new state', async () => {
  const [old, late] = await askBoth('Shop', ['coins'], (page) => page.evaluate(async () => {
    const old = window.ask('coins');
    document.querySelector('button').click();
    while (window.textIn('coins').data !== '40') await new Promise((resolve) => setTimeout(resolve));
    return [old, window.ask('coins')];
  }));
  assert.deepEqual([old, late].map((shown) => counted(shown).map(({ siblings }) => siblings.coins)), [[50], [40]]);
});

// ---- origin: where does the value live?

const originsOf = (shown) => Object.fromEntries(shown.map(({ text, origin }) => [text, origin]));
/** The origins of these texts after a click on another one, when the state no longer holds what the page loaded. */
const afterClick = (page, texts, click) => askBoth(page, texts, async (tab) => {
  await tab.click(`[data-t="${click}"]`);
  await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return tab.evaluate((all) => all.map((text) => window.ask(text)), texts);
}, { '/api/order': { id: 'o1', status: 'pending', rating: 2 } });

for (const [how, page] of [['with map', 'StatusMap'], ['as plain JSX', 'StatusPlain'], ['as a component with a prop', 'StatusProps'], ['from a memo', 'StatusMemo']]) {
  test(`origin: a constant button that equals the old status, written ${how}, lives nowhere`, async () => {
    const shown = await afterClick(page, ['pending', 'shipped'], 'shipped');
    assert.deepEqual(originsOf(shown), { pending: null, shipped: 'state' });
    assert.ok(shown[0].evidence.some(({ from, key }) => from === 'json' && key === 'status'), 'the old answer still holds it');
  });
}
test('origin: a ref is no state', async () => {
  assert.equal((await afterClick('StatusMemo', ['ref'], 'shipped'))[0].origin, null);
});
test('origin: the old rating in a bar from 1 to 5 lives nowhere', async () => {
  assert.deepEqual(originsOf(await afterClick('Stars', ['star-1', 'star-2', 'star-4'], 'star-4')), { 1: null, 2: null, 4: 'state' });
});
test('origin: a state, also further up, of a class, a store outside of React, a context or a list of texts', async () => {
  const mine = async (page, texts = ['mine'], data) => (await askBoth(page, texts, undefined, data)).map(({ origin }) => origin);
  assert.deepEqual(await mine('Fetched', ['mine'], { '/api/me': { id: 'u1', coins: 20 } }), ['state']);
  assert.deepEqual(await mine('Down'), ['state']);
  assert.deepEqual(await mine('Stores', ['bare', 'object']), ['state', 'state']);
  assert.deepEqual([await mine('Wallet'), await mine('Consumer'), await mine('AsChild', ['badge'])], [['state'], ['state'], ['state']]);
  assert.deepEqual([await mine('Tags', ['red']), await mine('FixedTags', ['red'])], [['state'], [null]]);
});
test('origin: a server component made the text, or the props of the last component that holds the value', async () => {
  const [before, handed, made, state] = await askBoth('FromServer', ['handed'], (page) => page.evaluate(() => {
    const element = document.querySelector('[data-t="handed"]'), fiber = fiberOf(element);
    const server = { name: 'Page', env: 'Server', owner: null, props: {} }, ask = () => { collector.beginSearch(); return window.ask('handed').origin; };
    const answers = [ask()], component = fiber._debugOwner;
    own(component, server);
    answers.push(ask());
    own(fiber, server);
    answers.push(ask());
    own(fiber, component);
    component.dependencies = { firstContext: { memoizedValue: { coins: 20 }, next: null } };
    if (component.alternate) component.alternate.dependencies = component.dependencies;
    answers.push(ask());
    return answers;
  }));
  assert.deepEqual([before, handed, made, state], [null, 'server', 'server', 'state']);
});
test('origin: props the whole app was rendered with came from the server, those of an element that no component made did not', async () => {
  assert.deepEqual((await askBoth('Given', ['bare', 'object', 'handed', 'constant'])).map(({ origin }) => origin), ['server', 'server', 'server', null]);
  assert.equal((await askBoth('Route', ['handed']))[0].origin, null);
});

test('piecesOf: a number is never cut, and what stands beside it as a sign is not in it', async () => {
  const texts = [
    // text, languages, what a click can mean: the whole text first
    ['57.3K followers', ['en'], '57.3K followers', '57.3K'], ['4.9K', ['en'], '4.9K'], ['$1.2M raised', ['en'], '$1.2M raised', '$1.2M'], ['Up to 1.2M $.', ['en'], 'Up to 1.2M $.', '1.2M $'], ['1.5K–2K a day', ['en'], '1.5K–2K a day', '1.5K', '2K'], ['3 billion views', ['en'], '3 billion views', '3 billion'], ['We have 57.3K.', ['en'], 'We have 57.3K.', '57.3K'],
    ['57,3 B takipçi', ['tr'], '57,3 B takipçi', '57,3 B'], ["1,2 Mn'den fazla", ['tr'], "1,2 Mn'den fazla", '1,2 Mn'], ['3 Mr', ['tr'], '3 Mr'], ['3 Mart', ['tr'], '3 Mart'], ['3B', ['en', 'tr'], '3B'], ['1,2 Mio. € Umsatz', ['de'], '1,2 Mio. € Umsatz', '1,2 Mio. €'],
    ['300 B of 5 m', ['en'], '300 B of 5 m', '300', '5'], ['57.3m long', ['en'], '57.3m long'], ['20 TL kaldı', ['tr'], '20 TL kaldı', '20'], ['5m ago', ['en'], '5m ago'], ['2.5x', ['en'], '2.5x'],
    ['/5', ['en'], '5'], [' /280 ', ['en'], '280'], ['#1042', ['en'], '1042'], ['♡ 57', ['en'], '57'], ['×2', ['en'], '2'], ['4/5', ['en'], '4/5', '4', '5'], ['$20', ['en'], '$20'], ['50 %', ['en'], '50 %'],
    ['(5.00)', ['en'], '(5.00)'], ['− 5', ['en'], '− 5'], ['-5', ['en'], '-5'], ['Coins: 20', ['en'], 'Coins: 20', '20'],
  ];
  const page = await open('19', 'cases', 'OwnBalance');
  try {
    const found = await page.evaluate((all) => all.map(([text, locales]) => {
      const pieces = collector.piecesOf(document.createTextNode(text), locales);
      return [text, locales, ...pieces.map((piece) => (piece.node.data.slice(piece.start, piece.end) === piece.text ? piece.text : 'not at its place'))];
    }), texts);
    assert.deepEqual(found, texts);
  } finally {
    await page.close();
  }
});
test('labelFor: another row of the list has no name for this one', async () => {
  const names = ['Painting', 'Inventory', 'Holiday', 'Rain', 'Snow', 'Frost', 'Storm', 'Level', 'Coins', 'Wins', 'Losses', 'Ada 1', 'Bo 1'];
  const labels = await askBoth('Unlabelled', names, (page) => page.evaluate((all) => all.map((name) => collector.labelFor(window.textIn(name))), names));
  assert.deepEqual(labels, ['Closed', 'Closed', 'Closed', 'Closed', 'Closed', 'Closed', 'Closed', 'Level', 'Coins', 'Wins', 'Losses', 'Ada', 'Bo']);
});
test('labelFor: a number in a sentence is not named by what stands before the sentence', async () => {
  const asked = [['due', '30'], ['turkish', '30'], ['money', '€30'], ['due', 'Payment due within 30 days.'], ['unit', '30'], ['alone', '30']];
  const labels = await askBoth('Sentences', asked, (page) => page.evaluate((all) => all.map(([name, text]) => collector.labelFor(window.textIn(name), text)), asked));
  assert.deepEqual(labels.slice(0, 4), [null, null, null, 'Price per seat']);
  assert.ok(labels.slice(4).every((label) => label !== null), 'an amount keeps the words before it');
});
test('labelFor: what a person would call the value', async () => {
  const long = 'The number of coins that this player has collected so far';
  const pages = [
    ['<p>Coins <b data-t="x">20</b></p>', 'Coins'], ['<p>Coins:\n  <b data-t="x">20</b></p>', 'Coins'], ['<p data-t="x">Coins: 20</p>', 'Coins'], ['<li>Ada Lovelace - <b data-t="x">20</b></li>', 'Ada Lovelace'],
    ['<p>Coins <b data-t="x" aria-label="Balance">20</b></p>', 'Balance'], ['<p>Coins <b aria-label="Balance"><i data-t="x">20</i></b></p>', 'Balance'],
    ['<label for="out">Total</label><p>Coins <output id="out" data-t="x">20</output></p>', 'Total'], ['<label>Total <output data-t="x">20</output></label>', 'Total'], ['<label><b data-t="x">20</b> points left</label>', 'points left'],
    ['<label for="out">*</label><p>Coins <output id="out" data-t="x">20</output></p>', 'Coins'],
    ['<table><thead><tr><th>Name</th><th>Coins</th></tr></thead><tbody><tr><td>Ada</td><td data-t="x">20</td></tr></tbody></table>', 'Coins'],
    ['<table><thead><tr><th colspan="2">Player</th><th>Coins</th></tr></thead><tbody><tr><td>1</td><td>Ada</td><td><b data-t="x">20</b></td></tr></tbody></table>', 'Coins'],
    ['<table><tr><th>Name</th><th>Coins</th></tr><tr><td>Ada</td><td data-t="x">20</td></tr></table>', 'Coins'], ['<table><tr><th>Coins</th><td data-t="x">20</td></tr></table>', 'Coins'],
    ['<table><tr><td>Coins</td><td data-t="x">20</td></tr></table>', 'Coins'], ['<dl><dt>Level</dt><dd>7</dd><dt>Coins</dt><dd data-t="x">20</dd></dl>', 'Coins'],
    ['<div><h3>Coins</h3><div><p><b data-t="x">20</b></p></div></div>', 'Coins'], ['<li><b>Ada</b> <i>7</i> <b data-t="x">20</b></li>', 'Ada'], [`<p>${long} <b data-t="x">20</b></p>`, long.slice(0, 40)],
    // The value stands over its label. The text before it belongs to the card before it.
    ['<div><div><b>7</b><i>Level</i></div><div><b data-t="x">20</b><i>Coins</i></div></div>', null], ['<b data-t="x">20</b>', null], ['<p>7 <b data-t="x">20</b></p>', null],
    ['<h3>Closed</h3><ul><li>Painting</li><li data-t="x">Inventory</li></ul>', 'Closed'], ['<ul><li>Painting</li><li data-t="x">Inventory</li><li>Holiday</li></ul>', null], ['<table><tr><td>Ada</td></tr><tr><td data-t="x">20</td></tr></table>', null],
  ];
  const page = await open('19', 'cases', 'OwnBalance');
  try {
    const labels = await page.evaluate((all) => all.map((html) => {
      document.body.innerHTML = html;
      return collector.labelFor(window.textIn('x'));
    }), pages.map(([html]) => html));
    assert.deepEqual(labels.map((label, i) => [pages[i][0], label]), pages);
  } finally {
    await page.close();
  }
});

// ---- To the end: which cell does the collector name?

/** The history after the requests of this page: every read of the page's data comes in through a SELECT. */
async function historyOf({ reads, data }) {
  const ids = [...new Set([...Object.keys(data).map((url) => `GET ${url}`), ...reads.map(({ requestId }) => requestId)])], tables = new Map(), queries = new Map();
  for (const { table, key, column, value } of reads) {
    const columns = tables.get(table) ?? new Map();
    if (!columns.has(column)) columns.set(column, { type: { number: 'int4', boolean: 'bool' }[typeof value] ?? 'text', primaryKey: key !== null && column in key });
    tables.set(table, columns);
  }
  // The reads of a row stand one after the other and start with its key. Rows with the same columns come from one query.
  const rows = [];
  for (const read of reads) {
    const last = rows.at(-1);
    if (last && read.key && last[0].key === read.key) last.push(read);
    else rows.push([read]);
  }
  for (const row of rows) {
    const { requestId, table } = row[0], names = row.map(({ column }) => column), id = JSON.stringify([requestId, table, names]);
    if (!queries.has(id)) queries.set(id, { requestId, table, names, values: [] });
    queries.get(id).values.push(row.map(({ value }) => value));
  }
  const tableIds = [...tables.keys()], position = (table, name) => [...tables.get(table).keys()].indexOf(name) + 1, store = new HistoryStore();
  await store.add([
    { t: 'catalog', db: 'd', identity: 'test:5432:1', name: 'test', searchPath: ['public'], timeZone: null, columns: [...tables].flatMap(([table, columns]) => [...columns].map(([column, more]) =>
      ({ tableId: 20_000 + tableIds.indexOf(table), schema: 'public', table, columnId: position(table, column), column, ...more }))) },
    ...ids.flatMap((id) => [{ t: 'request', id, method: 'GET', path: id.slice(4), at: 1 }, { t: 'response', id, status: 200, at: 3 }]),
    ...[...queries.values()].map(({ requestId, table, names, values }, i) => ({ t: 'sql', via: null, db: 'd', tx: null, text: `select ${names.map((name) => `"${name}"`).join(', ')} from "${table}"`, params: [],
      fields: names.map((name) => ({ name, codeName: null, tableId: 20_000 + tableIds.indexOf(table), columnId: position(table, name) })), rows: values, truncated: false, rowCount: values.length, error: null,
      requestId, site: { file: 'api.ts', line: i + 1 }, at: 2 })),
  ], 'run');
  const told = ({ requestId, table, key, column, value }) => JSON.stringify([requestId, table, key, column, value]);
  assert.deepEqual([...new Set(store.reads(ids).map((read) => told({ ...read, ...read.cell })))].sort(), [...new Set(reads.map(told))].sort(), 'the history knows what the page\'s data says');
  return { ids, store };
}
const nameOf = ({ table, column, key }) => `${table}.${column}[${key ? Object.values(key).join() : '?'}]`;
function verdict(source, truth) {
  const right = 'read' in source ? nameOf(source.read.cell) === truth : source.kind === truth;
  return source.kind === 'strong' || source.kind === 'weak' ? `${right ? 'right' : 'wrong'} ${source.kind}` : right ? 'right' : 'no claim';
}

test('a shortened number is the cell that is written so, and strong only if an object of the page has the full value', async () => {
  const posts = [{ id: 'p1', title: 'One', views: 4853, likes: 57 }, { id: 'p2', title: 'Two', views: 57_312, likes: 4 }, { id: 'p3', title: 'Three', views: 912_000, likes: 58 }];
  const reads = posts.flatMap((post) => { const key = { id: post.id }; return Object.entries(post).map(([column, value]) => ({ requestId: 'GET /api/posts', table: 'posts', key, column, value })); });
  const { ids, store } = await historyOf({ reads, data: { '/api/posts': posts } });
  const requests = [{ id: 'GET /api/posts', method: 'GET', path: '/api/posts', status: 200, clickId: null, label: null, json: posts }];
  const verdict = (shown, locales = LOCALES) => {
    const { fed, older } = store.find(shown.text, locales, ids), source = findSource({ ...shown, locales }, fed, older, ids, store);
    return [source.kind, ...('read' in source ? [nameOf(source.read.cell)] : [])].join(' ');
  };
  const [one, two, turkish, written, total] = await askBoth('Shortened', [['p1', '4.9K', requests], ['p2', '57.3K', requests], ['turkish', null, requests], ['written', '57.3K', requests], ['total', '57', requests]],
    (page) => page.evaluate((all) => all.map(([name, part, list]) => {
      const node = window.textIn(name), locales = name === 'turkish' ? ['tr'] : ['en-US'], text = part ?? node.data;
      return { text, ...collector.evidenceFor(node, text, locales, list) };
    }), [['p1', '4.9K', requests], ['p2', '57.3K', requests], ['turkish', null, requests], ['written', '57.3K', requests], ['total', '57', requests]]), posts);
  assert.deepEqual([one, two].map((shown) => verdict(shown)), ['strong posts.views[p1]', 'strong posts.views[p2]']);
  assert.deepEqual([one.evidence[0].key, one.evidence[0].row, two.evidence[0].siblings.id], ['views', 'bound', 'p2']);
  assert.equal(verdict(turkish, ['tr']), 'weak posts.views[p2]');
  assert.deepEqual([written.literal, verdict(written)], [true, 'weak posts.views[p2]']);
  assert.deepEqual([total.literal, verdict(total)], [true, 'weak posts.likes[p1]'], 'the 57 in "3/57" stands in the code');
});
test('a shortened number of which the page only has the number: weak, whatever an answer says', async () => {
  const post = { id: 'p2', title: 'Two', views: 57_312 }, key = { id: 'p2' }, [lone] = await askBoth('LoneNumber', ['lone'], undefined, { '/api/post': post });
  const { ids, store } = await historyOf({ reads: Object.entries(post).map(([column, value]) => ({ requestId: 'GET /api/post', table: 'posts', key, column, value })), data: { '/api/post': post } });
  const { fed, older } = store.find('57.3K', LOCALES, ids), { kind, read } = findSource(lone, fed, older, ids, store);
  assert.deepEqual([lone.text, lone.origin, lone.evidence.map(({ from }) => from), kind, read.cell.column], ['57.3K', 'state', ['json'], 'weak', 'views']);
  const exact = findSource({ ...lone, text: '57312' }, ...Object.values(store.find('57312', LOCALES, ids)), ids, store);
  assert.equal(exact.kind, 'strong', 'the full number is no guess');
});

/** What becomes of every text on these pages. */
async function verdictsOf(version, pages) {
  const queue = [...pages], results = [];
  await Promise.all(Array.from({ length: Math.min(6, pages.length) }, async () => {
    const tab = await browser.newPage();
    try {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const names = Object.keys(next.truth), { ids, store } = await historyOf(next);
        await open(version, next.file, next.page, { data: next.data, texts: names, tab });
        for (const [i, shown] of (await tab.evaluate((all) => all.map((name) => window.ask(name)), names)).entries()) {
          const { fed, older } = store.find(shown.text, LOCALES, ids), source = findSource(shown, fed, older, ids, store);
          results.push({ name: `${next.title ?? next.page} ${names[i]}`, page: next, rowHints: shown.rowHints, verdict: verdict(source, next.truth[names[i]]) });
        }
      }
    } finally {
      await tab.close();
    }
  }));
  return results;
}

/** All other texts on the pages with groups are strong matches on the right row. */
const DOUBTFUL = {
  // The quantity of this line is also the total of its order.
  'OrderGroups quantity-l2': 'no claim', 'OrderGroups total-l2': 'no claim', 'OrderLines quantity-l2': 'no claim', 'OrderLines total-l2': 'no claim',
  // A reply or a comment refers to it and has as many likes.
  'Comments c1': 'right weak', 'CommentTree c1': 'right weak', 'Posts p1': 'right weak',
  // Quantity 2 in the second row: it could be the number of the row.
  'LoadedLines quantity-l2': 'right weak',
};
for (const version of Object.keys(REACTS)) test(`React ${version}: rows that also carry the id of their group`, async () => {
  const verdicts = Object.fromEntries((await verdictsOf(version, grouped)).map(({ name, verdict }) => [name, verdict]));
  assert.equal(Object.keys(verdicts).length, 35);
  assert.deepEqual(verdicts, Object.fromEntries(Object.keys(verdicts).map((name) => [name, DOUBTFUL[name] ?? 'right strong'])));
});

for (const version of Object.keys(REACTS)) test(`React ${version}: a key that only counts the places names no row, a small number that is an id does`, async () => {
  const told = (results) => Object.fromEntries(results.map(({ name, verdict, rowHints }) => [name, [verdict, ...rowHints].join(' ')]));
  // Ada has other coins than the rest, so she needs no key.
  assert.deepEqual(told(await verdictsOf(version, counting)), { 'RankedByServer 1': 'no claim', 'RankedByServer 2': 'no claim', 'OnlyNumbers 1': 'no claim', 'OnlyNumbers 2': 'no claim',
    'WithTotal 1': 'no claim', 'WithTotal 2': 'no claim', 'WithHead 1': 'no claim', 'WithHead 2': 'no claim', 'Teams 7': 'no claim', 'Teams 8': 'no claim', 'Teams 9': 'right weak',
    ...Object.fromEntries(['RankedHere', 'RankedHere, long names'].flatMap((page) => [1, 2, 3, 4, 5].map((id) => [`${page} ${id}`, id === 1 ? 'right weak' : 'no claim']))),
    'Window 3': 'no claim', 'Window 4': 'no claim', 'Window 5': 'no claim' });
  assert.deepEqual(told(await verdictsOf(version, byId)), { 'Profile 2': 'right strong 2', ...Object.fromEntries(['ById', 'ByIdSorted', 'ByIdSorted, the newest first']
    .flatMap((page) => [1, 2, 3, 4, 5].map((id) => [`${page} ${id}`, `right strong ${id}`]))) });
});

/** Numbers that the page made up or that the server worked out, and that also stand in the row. Nothing on the page tells them apart. */
const UNSEEN = ['order-plain row-u2', 'Profile static', 'F9 sum-1', 'H5 pct', 'H5 left', 'ProductPage avg', 'Usage mb'];

for (const version of Object.keys(REACTS)) test(`React ${version}: 348 texts, at most 7 wrong strong matches and none that is not known`, async (t) => {
  const results = await verdictsOf(version, [...first, ...rest]), early = results.filter(({ page }) => first.includes(page));
  const count = (list, kind) => list.filter((result) => result.verdict === kind).length;
  t.diagnostic(`strong: ${count(results, 'right strong')} right, ${count(results, 'wrong strong')} wrong; of the first 117: ${count(early, 'right strong')} right, ${count(early, 'wrong strong')} wrong`);
  assert.deepEqual([early.length, results.length], [117, 348]);
  assert.deepEqual(results.filter((result) => result.verdict === 'wrong strong').map(({ name }) => name).filter((name) => !UNSEEN.includes(name)), [], 'a new wrong strong match');
  assert.ok(count(early, 'wrong strong') <= 5 && count(early, 'right strong') >= 52, `the first 117: ${count(early, 'wrong strong')} wrong, ${count(early, 'right strong')} right`);
  assert.ok(count(results, 'wrong strong') <= 7 && count(results, 'right strong') >= 143, `all 348: ${count(results, 'wrong strong')} wrong, ${count(results, 'right strong')} right`);
});
