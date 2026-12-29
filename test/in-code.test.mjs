import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { findInCode } from '../dist/collector/in-code.js';
import { allowed } from './support/speed.mjs';

const folders = [];
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

async function project(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bw-code-'));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

/** `hint`: what the page knows. `text`: all of the text, if the value is only a part of it. */
async function find(files, shown, { text = shown, label = null, page = '/', locales = ['tr'], ...hint } = {}) {
  const root = typeof files === 'string' ? files : await project(files);
  return findInCode({ text, tag: 'span', id: '', classes: [], nth: 0, of: 1, places: [], ...hint }, { text: shown, locales }, label, page, [root]);
}
const at = (site) => site && `${site.file}:${site.line}`;
const places = (found) => found.others.map(at);

const SHOP = `<!doctype html>
<body>
<ul>
<li>Mini <span class="price">499 TL</span></li>
<li>Pro <span class="price">1.499 TL</span></li>
<li>Dev <span class="price">1.499 TL</span></li>
</ul>
<p>Pro costs 1.499 TL a year, 1.499 TL!</p>
</body>
`;

test('a price that is written into the page: its own line, and where the same one stands besides', async () => {
  const found = await find({ 'index.html': SHOP }, '1.499 TL', { classes: ['price'], nth: 1, of: 2 });
  assert.equal(found.how, 'hand');
  assert.equal(found.exact, true);
  assert.equal(at(found.site), 'index.html:6');
  assert.equal(found.written, '<span class="price">1.499 TL</span>');
  assert.deepEqual(places(found), ['index.html:5', 'index.html:8']);
  assert.equal(found.form, null);
});

test('the page has another number of the same texts than the file: no line is called the right one', async () => {
  const found = await find({ 'index.html': SHOP }, '1.499 TL', { classes: ['price'], nth: 2, of: 5 });
  assert.equal(found.exact, false);
  assert.equal(at(found.site), 'index.html:5');
  assert.deepEqual(places(found), ['index.html:6', 'index.html:8']);
});

test('of several pages with the same text, the one that is open counts', async () => {
  const page = '<p>Phone: <b>0212 555 10 20</b></p>\n';
  const files = { 'index.html': page, 'about.html': `\n${page}`, 'shop/index.html': `\n\n${page}` };
  const hint = { tag: 'b' };
  assert.equal(at((await find(files, '0212 555 10 20', { ...hint, page: '/about' })).site), 'about.html:2');
  assert.equal(at((await find(files, '0212 555 10 20', { ...hint, page: '/about.html' })).site), 'about.html:2');
  assert.equal(at((await find(files, '0212 555 10 20', { ...hint, page: '/shop/' })).site), 'shop/index.html:3');
  assert.equal(at((await find(files, '0212 555 10 20', { ...hint, page: '/' })).site), 'index.html:1');
  assert.deepEqual(places(await find(files, '0212 555 10 20', { ...hint, page: '/' })), ['about.html:2', 'shop/index.html:3']);
});

test('a script fills an element that it finds by its id', async () => {
  const html = '<p>Total <b id="total">0</b></p>\n<script src="a.js"></script>\n';
  const direct = await find({ 'index.html': html, 'a.js': "const sum = add(2, 3);\n\ndocument.getElementById('total').textContent = money(sum);\n" }, '2.998', { tag: 'b', id: 'total' });
  assert.equal(direct.how, 'computed');
  assert.equal(at(direct.shownAt), 'a.js:3');
  assert.equal(direct.name, 'sum');
  assert.equal(direct.count, 0);
  const byName = await find({ 'index.html': html, 'a.js': "const PRICE = 2998;\nconst box = document.querySelector('#total');\nbox.textContent = money(PRICE);\n" }, '2.998', { tag: 'b', id: 'total' });
  assert.equal(byName.how, 'constant');
  assert.equal(byName.exact, true);
  assert.equal(at(byName.site), 'a.js:1');
  assert.equal(at(byName.shownAt), 'a.js:3');
  assert.equal(byName.form, '2998');
});

const APP = {
  'src/data/plans.ts': "export const plans = [\n  { name: 'Mini', price: 499 },\n  { name: 'Pro', price: 1499 },\n];\n",
  'src/Price.tsx': "export function Price({ amount }: { amount: number }) {\n  const text = new Intl.NumberFormat('tr').format(amount);\n  return (\n    <span className=\"price\">{text} TL</span>\n  );\n}\n",
  'src/App.tsx': `import { plans } from './data/plans';
import { Price } from './Price';

export function App() {
  const total = plans.reduce((sum, { price }) => sum + price, 0);
  const DELIVERY = 75;
  return (
    <main>
      {plans.map(({ name, price }) => <p key={name}>{name} <Price amount={price} /></p>)}
      <p>Setup <em>250 TL</em></p>
      <p>Support <Price amount={7750} /></p>
      <strong>{total}</strong>
      <i>{DELIVERY} TL</i>
      <Card title="Year"><Price amount={total} /></Card>
    </main>
  );
}
`,
};
const price = { tag: 'span', file: 'src/Price.tsx', line: 4, column: 5 };

test('React: a number of the data that a component gets and shows in another form', async () => {
  const found = await find(APP, '1.499', { text: '1.499 TL', classes: ['price'], label: 'Pro', places: [price, { tag: 'Price', file: 'src/App.tsx', line: 9, column: 63 }] });
  assert.equal(found.how, 'constant');
  assert.equal(found.exact, false);
  assert.equal(at(found.site), 'src/data/plans.ts:3');
  assert.equal(found.form, '1499');
  assert.equal(at(found.shownAt), 'src/Price.tsx:4');
  assert.equal(at(found.givenBy), 'src/App.tsx:9');
  assert.equal(found.written, "{ name: 'Pro', price: 1499 },");
  assert.deepEqual(found.others, []);
});

test('React: a number that is handed to the component as it is', async () => {
  const found = await find(APP, '7.750', { text: '7.750 TL', classes: ['price'], label: 'Support', places: [price, { tag: 'Price', file: 'src/App.tsx', line: 11, column: 18 }] });
  assert.equal(found.how, 'constant');
  assert.equal(found.exact, true);
  assert.equal(at(found.site), 'src/App.tsx:11');
  assert.equal(at(found.shownAt), 'src/Price.tsx:4');
});

test('React: a text of the component itself, a constant beside it, and a sum', async () => {
  const hand = await find(APP, '250 TL', { tag: 'em', label: 'Setup', places: [{ tag: 'em', file: 'src/App.tsx', line: 10, column: 16 }] });
  assert.deepEqual([hand.how, hand.exact, at(hand.site), hand.written, hand.shownAt], ['hand', true, 'src/App.tsx:10', '<em>250 TL</em>', null]);
  const constant = await find(APP, '75', { text: '75 TL', tag: 'i', places: [{ tag: 'i', file: 'src/App.tsx', line: 13, column: 7 }] });
  assert.deepEqual([constant.how, constant.exact, at(constant.site), at(constant.shownAt), constant.form], ['constant', true, 'src/App.tsx:6', 'src/App.tsx:13', null]);
  const sum = await find(APP, '1.998', { tag: 'strong', places: [{ tag: 'strong', file: 'src/App.tsx', line: 12, column: 7 }] });
  assert.deepEqual([sum.how, sum.site, at(sum.shownAt), sum.written, sum.name, sum.count], ['computed', null, 'src/App.tsx:12', '{total}', 'total', 0]);
});

test('React: what was computed is told by the name that the component got', async () => {
  const found = await find(APP, '1.998', { text: '1.998 TL', classes: ['price'], places: [price, { tag: 'Price', file: 'src/App.tsx', line: 14, column: 26 }] });
  assert.equal(found.how, 'computed');
  assert.equal(at(found.shownAt), 'src/Price.tsx:4');
  assert.equal(at(found.givenBy), 'src/App.tsx:14');
  assert.equal(found.name, 'total');
});

test('React: a component that shows its children, and one of a library', async () => {
  const files = { 'src/Big.tsx': 'export const Big = ({ children }) => <b className="big">{children}</b>;\n', 'src/App.tsx': 'export const App = () => (\n  <main>\n    <Big>1.499 TL</Big>\n    <Stat label="Price" value={1499} />\n  </main>\n);\n' };
  const own = await find(files, '1.499 TL', { tag: 'b', classes: ['big'], places: [{ tag: 'b', file: 'src/Big.tsx', line: 1, column: 40 }, { tag: 'Big', file: 'src/App.tsx', line: 3, column: 5 }] });
  assert.deepEqual([own.how, own.exact, at(own.site), at(own.shownAt), own.written], ['hand', true, 'src/App.tsx:3', 'src/Big.tsx:1', '<Big>1.499 TL</Big>']);
  const library = await find(files, '1.499', { tag: 'div', places: [{ tag: 'Stat', file: 'src/App.tsx', line: 4, column: 5 }] });
  assert.deepEqual([library.how, library.exact, at(library.site), library.form], ['constant', true, 'src/App.tsx:4', '1499']);
});

test('the files as frameworks and bundlers name them', async () => {
  const root = await project(APP), full = path.join(root, 'src/App.tsx').replaceAll('\\', '/');
  for (const file of [full, `file:///${full.replace(/^\//, '')}`, '/src/App.tsx', 'http://localhost:5173/src/App.tsx?t=1', 'http://localhost:5173/src/App.tsx', 'turbopack:///[project]/src/App.tsx', 'webpack-internal:///(app-pages-browser)/./src/App.tsx',
    'webpack://_N_E/./src/App.tsx', `/@fs/${full.replace(/^\//, '')}`, './src/App.tsx', 'App.tsx']) {
    const found = await find(root, '250 TL', { tag: 'em', places: [{ tag: 'em', file, line: 10, column: 16 }] });
    assert.equal(at(found?.site), 'src/App.tsx:10', file);
    assert.equal(found.exact, true, file);
  }
});

test('a server component of Next.js is found through the map beside its built file', async () => {
  // The same text stands in a second file: only the map says which of them it is.
  const root = await project({ ...APP, 'src/Another.tsx': APP['src/App.tsx'], '.next/dev/server/chunks/ssr/[a]_b.js': 'x\n',
    '.next/dev/server/chunks/ssr/[a]_b.js.map': JSON.stringify({ version: 3, sources: ['turbopack:///[project]/src/App.tsx'], mappings: ';AASe' }) });
  const built = path.join(root, '.next/dev/server/chunks/ssr/[a]_b.js');
  for (const address of [pathToFileURL(built).href, ...path.sep === '\\' ? [encodeURI(built)] : []]) {
    const found = await find(root, '250 TL', { tag: 'em', places: [{ tag: 'em', file: `about://React/Server/${address}?3`, line: 2, column: 4 }] });
    assert.deepEqual([at(found.site), found.exact], ['src/App.tsx:10', true], address);
  }
});

test('no file outside of the project is read, and none of a library', async () => {
  const outside = await project({ 'secret.html': '<span>1.499 TL</span>\n' });
  const root = await project({ 'index.html': '<p>nothing</p>\n', 'node_modules/a/index.html': '<span>1.499 TL</span>\n', 'dist/index.html': '<span>1.499 TL</span>\n', '.env.html': '' });
  for (const file of [path.join(outside, 'secret.html'), `../${path.basename(outside)}/secret.html`, 'node_modules/a/index.html', `file:///${path.join(outside, 'secret.html').replaceAll('\\', '/').replace(/^\//, '')}`]) {
    assert.equal(await find(root, '1.499 TL', { places: [{ tag: 'span', file, line: 1, column: 1 }] }), null, file);
  }
});

test('Vue names the file only', async () => {
  const files = {
    'src/Price.vue': '<script setup>\ndefineProps({ amount: Number });\n</script>\n\n<template>\n  <span class="price">{{ amount.toLocaleString(\'tr\') }} TL</span>\n</template>\n',
    'src/App.vue': '<script setup>\nimport Price from \'./Price.vue\';\nconst total = 1499 * 2;\n</script>\n\n<template>\n  <main>\n    <p>Setup <em>250 TL</em></p>\n    <p>Pro <Price :amount="1499" /></p>\n    <strong>{{ total }}</strong>\n  </main>\n</template>\n' };
  const hand = await find(files, '250 TL', { tag: 'em', places: [{ tag: 'em', file: 'src/App.vue' }] });
  assert.deepEqual([hand.how, hand.exact, at(hand.site)], ['hand', true, 'src/App.vue:8']);
  const constant = await find(files, '1.499', { text: '1.499 TL', classes: ['price'], places: [{ tag: 'span', file: 'src/Price.vue' }, { tag: 'Price', file: 'src/App.vue' }] });
  assert.deepEqual([constant.how, constant.exact, at(constant.site), at(constant.shownAt), constant.form], ['constant', true, 'src/App.vue:9', 'src/Price.vue:6', '1499']);
  const sum = await find(files, '2998', { tag: 'strong', places: [{ tag: 'strong', file: 'src/App.vue' }] });
  assert.deepEqual([sum.how, at(sum.shownAt), sum.name, sum.written], ['computed', 'src/App.vue:10', 'total', '{{ total }}']);
});

test('Svelte and Astro', async () => {
  const files = { 'src/App.svelte': '<script>\n  let total = $state(1499 * 2);\n</script>\n\n<main>\n  <p>Setup <em>250 TL</em></p>\n  <strong>{total}</strong>\n</main>\n',
    'src/pages/index.astro': '---\nconst year = 2998 + 1;\n---\n<html><body>\n  <p>Setup <em>300 TL</em></p>\n  <strong>{year}</strong>\n</body></html>\n' };
  const hand = await find(files, '250 TL', { tag: 'em', places: [{ tag: 'em', file: 'src/App.svelte', line: 6, column: 12 }] });
  assert.deepEqual([hand.how, hand.exact, at(hand.site)], ['hand', true, 'src/App.svelte:6']);
  const sum = await find(files, '2998', { tag: 'strong', places: [{ tag: 'strong', file: 'src/App.svelte', line: 7, column: 3 }] });
  assert.equal(at(sum.shownAt), 'src/App.svelte:7');
  const astro = await find(files, '300 TL', { tag: 'em', places: [{ tag: 'em', file: 'src/pages/index.astro', line: 5, column: 12 }] });
  assert.deepEqual([astro.how, at(astro.site)], ['hand', 'src/pages/index.astro:5']);
});

test('an app that was built tells nothing, but its text is found by the element', async () => {
  const found = await find(APP, '250 TL', { tag: 'em' });
  assert.deepEqual([found.how, found.exact, at(found.site)], ['hand', true, 'src/App.tsx:10']);
  const filled = await find(APP, '1.998', { text: '1.998 TL', classes: ['price'] });
  assert.deepEqual([filled.how, at(filled.shownAt), filled.name], ['computed', 'src/Price.tsx:4', 'amount']);
});

test('a small number stands everywhere: a place needs more than the number', async () => {
  const files = { 'src/a.ts': 'export const width = 20;\nfor (let i = 0; i < 20; i++) wait(20);\n', 'src/App.tsx': 'export const App = ({ user }) => <b>{user.coins}</b>;\n' };
  const none = await find(files, '20', { tag: 'b', places: [{ tag: 'b', file: 'src/App.tsx', line: 1, column: 34 }] });
  assert.deepEqual([none.how, at(none.shownAt), none.name], ['computed', 'src/App.tsx:1', 'user.coins']);
  const named = await find({ ...files, 'src/start.ts': 'export const start = { coins: 20, gems: 5 };\n' }, '20', { tag: 'b', places: [{ tag: 'b', file: 'src/App.tsx', line: 1, column: 34 }] });
  assert.deepEqual([named.how, named.exact, at(named.site)], ['constant', false, 'src/start.ts:1']);
  assert.equal(await find({ 'src/a.ts': files['src/a.ts'] }, '20', { tag: 'b' }), null);
});

test('a text, not a number', async () => {
  const files = { 'src/App.jsx': "const title = 'Free shipping';\nexport const App = () => <h2>{title}</h2>;\n", 'locales/en.json': '{ "shipping": "Free shipping" }\n' };
  const found = await find(files, 'Free shipping', { tag: 'h2', places: [{ tag: 'h2', file: 'src/App.jsx', line: 2, column: 26 }] });
  assert.deepEqual([found.how, found.exact, found.isNumber, at(found.site), places(found)], ['constant', true, false, 'src/App.jsx:1', ['locales/en.json:1']]);
});

test('text and values in one element: only what is really written counts as written', async () => {
  const files = { 'src/App.jsx': 'export const App = ({ n }) => (\n  <p>\n    3 of {n} seats, 40 TL each\n  </p>\n);\n' };
  const place = [{ tag: 'p', file: 'src/App.jsx', line: 2, column: 3 }];
  const written = await find(files, '40', { text: '3 of 12 seats, 40 TL each', tag: 'p', places: place });
  assert.deepEqual([written.how, at(written.site)], ['hand', 'src/App.jsx:3']);
  const filled = await find(files, '12', { text: '3 of 12 seats, 40 TL each', tag: 'p', places: place });
  assert.deepEqual([filled.how, filled.name], ['computed', 'n']);
  const either = await find(files, '3', { text: '3 of 3 seats, 40 TL each', tag: 'p', places: place });
  assert.equal(either.how, 'computed');
});

test('broken code and odd input do no harm', async () => {
  const files = { 'a.html': '<p><b>1.499 TL</i></p><div class="x', 'b.jsx': 'const a = `${`; <b>{', 'c.vue': '<template><b>{{ x', 'd.js': `const a = "${'\\'.repeat(5000)}`, 'e.html': '<'.repeat(20_000), 'f.jsx': '{'.repeat(5_000) };
  const start = Date.now();
  const found = await find(files, '1.499 TL', { tag: 'b', places: [{ tag: 'b', file: 'b.jsx', line: 900, column: -4 }, { tag: null, file: '\0', line: 1 }] });
  assert.equal(at(found.site), 'a.html:1');
  assert.ok(Date.now() - start < allowed(3_000));
});

test('no secret on the same line is shown: by its name, by its form, in an address, or where the line is cut', async () => {
  const key = ['sk', 'live', '51Hq8ZbXyzAbCd'].join('_'), long = 'Zq7'.repeat(40);
  for (const [line, secret] of [
    [`const plan = { price: 1499, apiKey: 'Kx9mTq2v' };`, 'Kx9mTq2v'],
    [`const plan = { "price": 1499, "pin": 4821 };`, '4821'],
    [`pay('${key}', 1499);`, key],
    [`pay('postgres://shop:Kx9mTq2v@db.example.com/shop', 1499);`, 'Kx9mTq2v'],
    [`pay('https://example.com/pay?access_token=Kx9mTq2v&x=1', 1499);`, 'Kx9mTq2v'],
    [`const plan = { apiKey: '${long}', price: 1499, name: '${'a '.repeat(60)}' };`, 'Zq7'],
    [`pay('postgres://shop:Kx9/mTq@2v@db.example.com/shop', 1499);`, '2v@'],
    [`pay('${['npm', 'a1B2'.repeat(9)].join('_')}', 1499);`, 'a1B2'],
    [`pay({ headers: 'Authorization: Bearer Kx9mTq2vLp' }, 1499);`, 'Kx9mTq2v'],
  ]) {
    const found = await find({ 'src/plans.js': `${line}\n` }, '1.499', { text: '1.499 TL' });
    assert.match(found.written, /1499/, line);
    assert.ok(!found.written.includes(secret), found.written);
    assert.ok(found.written.includes('•••'), found.written);
  }
  const plain = 'const token = nextToken(1499), host = `http://localhost:${port}/pay`;';
  assert.equal((await find({ 'src/plans.js': `${plain}\n` }, '1.499', { text: '1.499 TL' })).written, plain, 'what is no secret stays');
  const page = await find({ 'index.html': '<p data-token="Kx9mTq2v">1.499 TL</p>\n' }, '1.499 TL', { tag: 'p' });
  assert.equal(page.written, '<p data-token="•••">1.499 TL</p>');
});
