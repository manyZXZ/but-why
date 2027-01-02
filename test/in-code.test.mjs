import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { findInCode } from '../dist/collector/in-code.js';
import { answerPage } from '../dist/collector/api.js';
import { HistoryStore } from '../dist/collector/store.js';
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
async function find(files, shown, { text = shown, label = null, page = '/', locales = ['tr'], python = false, evidence, ...hint } = {}) {
  const root = typeof files === 'string' ? files : await project(files);
  return findInCode({ text, tag: 'span', id: '', classes: [], nth: 0, of: 1, places: [], ...hint }, { text: shown, locales, evidence }, label, page, [root], () => python);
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

const py = { tag: 'b', python: true };

test('Python: a constant in a .py file, shown by a Jinja template', async () => {
  for (const template of ['templates/plans.jinja', 'templates/plans.j2', 'templates/plans.html']) {
    const found = await find({ [template]: '<p>Pro <b class="price">{{ price }}</b></p>\n', 'app.py': 'PRICE = 10\n\n# the price was 4999 before, then 1499\ndef plans():\n    price = 1499  # a month\n    return price // 2\n' },
      '1.499', { ...py, classes: ['price'] });
    assert.deepEqual([found.how, at(found.site), at(found.shownAt), found.written, places(found)], ['constant', 'app.py:5', `${template}:1`, 'price = 1499  # a month', []], template);
  }
});

test('Python: a number in a comment or in a docstring is no source, and // is no comment', async () => {
  const Q = '"""';
  for (const code of ['# 1499\nx = 1  # 1499\n', `${Q}\nIt costs 1499.\n${Q}\n`, `def f():\n    ${Q}1499${Q}\n`, `def f():\n    ${Q}It costs 1499${Q}  # x\n`, 'def f():\n    "1499"\n',
    `class A:\n    r'1499'\n`, `${Q}\nsay \\${Q} 1499\n${Q}\nx = 1\n`]) {
    assert.equal(await find({ 'app.py': code }, '1.499', py), null, code);
  }
  for (const [code, line] of [['x = total // 100; TAG = "#"; PRICE = 1499\n', 1], [`${Q}\nsay \\${Q} and\n${Q}\nPRICE = 1499\n`, 4], ['x = [\n    "1499"\n]\n', 2], ['x = f(\n    "1499",\n)\n', 2],
    ['x = \\\n    "1499"\n', 2], [`render(${Q}\n<p>1499</p>\n${Q})\n`, 2]]) {
    assert.equal(at((await find({ 'app.py': code }, '1.499', py))?.site), `app.py:${line}`, code);
  }
});

test('Python: secrets on typed lines and in comments do not reach the card', async () => {
  for (const code of ['def f(price: int = 1499, api_key: str = "sk-hunter2"): pass\n', 'PASSWORD: str = "hunter2"; PRICE = 1499\n', 'PRICE = 1499  # password=hunter2\n',
    'password: Optional[str] = os.getenv("P", "hunter2") or price(1499)\n']) {
    const found = await find({ 'app.py': code }, '1.499', py);
    assert.ok(found?.written.includes('1499'), code);
    assert.ok(!found.written.includes('hunter2'), found.written);
  }
});

test('Python: installed packages, caches and virtual environments are not searched, a folder that is only named env is', async () => {
  const other = 'PRICE = 1499\n';
  const found = await find({ 'venv/pyvenv.cfg': '', 'venv/a.py': other, 'x/site-packages/a.py': other, '__pycache__/a.py': other, '.venv/a.py': other, 'src/env/a.py': other,
    'shop/models/0001.py': other }, '1.499', py);
  assert.deepEqual([at(found.site), ...places(found)].sort(), ['shop/models/0001.py:1', 'src/env/a.py:1']);
});

test('a project in which no Python has reported is searched as before', async () => {
  const price = 'export const price = 1499;\n';
  for (const file of ['src/env/prices.ts', 'venv/prices.js', '__pycache__/a.js']) assert.equal(at((await find({ [file]: price }, '1.499', { tag: 'b' }))?.site), `${file}:1`, file);
  assert.equal(await find({ 'scripts/seed.py': 'price = 1499\n', 'a.j2': '<b>1499</b>\n' }, '1.499', { tag: 'b' }), null);
});

test('Python: a text that goes on over a line of Windows, and thousands of secrets on one line', async () => {
  assert.equal(await find({ 'app.py': 'x = "abc \\\r\n it\'s"  # 1499\r\n' }, '1.499', py), null);
  const started = performance.now();
  await find({ 'app.py': 'token: str = "a"; '.repeat(25_000) }, '1.499', py);
  assert.ok(performance.now() - started < 5_000);
});

test('Python: in a text over several lines only what stands between two tags counts: no sentence and no SQL', async () => {
  const Q = '"""';
  for (const code of [`MAIL = ${Q}\nIt costs 1499 a month.\n${Q}\n`, `cur.execute(${Q}\n  SELECT * FROM plans WHERE a > 1 LIMIT 1499\n${Q})\n`, `@app.get("/", description=${Q}\nReturns 1499 rows\n${Q})\n`,
    `T = ${Q}\n<p data-n="1499">x</p> costs 1499\n${Q}\n`]) {
    assert.equal(await find({ 'app.py': code }, '1.499', py), null, code);
  }
  const found = await find({ 'app.py': `MAIL = ${Q}\nIt costs 1499 a month.\n${Q}\nPRICE = 1499\n` }, '1.499', py);
  assert.deepEqual([at(found.site), places(found)], ['app.py:4', []]);
  assert.equal(at((await find({ 'app.py': `T = ${Q}\n<ul>\n<li><b>1499</b></li>\n</ul>\n${Q}\n` }, '1.499', py)).site), 'app.py:3');
});

test('Python: only a secret is veiled, not what stands beside it', async () => {
  for (const code of ['plan(token="x", price="1499")\n', 'def f(api_key: str = "hunter2", price: str = "1499"): pass\n', 'C = {"password": "hunter2", "price": "1499"}\n',
    'os.environ["SECRET_KEY"] = "hunter2"; PRICE = "1499"\n', 'key: dict[str, int] = {}; token: Optional[str] = "hunter2"; PRICE = "1499"\n']) {
    const { written } = await find({ 'app.py': code }, '1.499', py);
    assert.ok(written.includes('1499') && !written.includes('hunter2'), written);
  }
});

test('Python: the value of a secret name is hidden in every way of writing a text, and only that value', async () => {
  const Q = '"""', A = "'''";
  const ways = ['"hunter2"', `${Q}hunter2${Q}`, `${A}hunter2${A}`, 'b"hunter2"', 'r"hunter2"', 'f"hunter2"', 'rb"hunter2"', `Rb${Q}hunter2${Q}`, '"hunter2" "hunter2"', 'b"x" b"hunter2"', '("x" "hunter2")'];
  for (const way of ways) {
    for (const code of [`f(1499, password=${way}, price="1499")`, `password: bytes = ${way}; PRICE = 1499`, `C = {"password": ${way}, "price": 1499}`, `os.environ["SECRET_KEY"] = ${way}; PRICE = 1499`]) {
      const { written } = await find({ 'app.py': `${code}\n` }, '1.499', py);
      assert.ok(written.includes('1499') && !written.includes('hunter2') && !written.includes('"x"'), `${code} -> ${written}`);
    }
  }
  for (const code of [`password = ${Q}\nhunter2 <b>1499</b>\n${Q}\n`, `password: str = ${A}abc\n<b>1499</b> hunter2${A}\n`]) {
    const found = await find({ 'app.py': code }, '1.499', py);
    assert.ok(!found?.written.includes('hunter2'), found?.written);
  }
  const template = await find({ 'a.j2': '<p>{% set password = b"hunter2" %}<b>1499</b></p>\n' }, '1.499', py);
  assert.ok(!template.written.includes('hunter2'), template.written);
});

test('Python: each way of naming a secret with each way of writing its value: the value is hidden, the neighbour stays readable', async () => {
  const names = [(v) => `f(password=${v}, price="1499")`, (v) => `SECRET_KEY = ${v}; PRICE = "1499"`, (v) => `password: str = ${v}; PRICE = "1499"`,
    (v) => `def f(api_key: Annotated[str, Header(alias="X-Key")] = ${v}, n: str = "1499"): pass`, (v) => `f((password := ${v}), "1499")`, (v) => `C = {"password": ${v}, "price": "1499"}`,
    (v) => `os.environ["SECRET_KEY"] = ${v}; PRICE = "1499"`];
  const values = ['"hunter2"', '"""hunter2"""', 'rb"hunter2"', 't"hunter2"', '"x" "hunter2"', '("x" "hunter2")', '("x"\n    "hunter2")', 'os.getenv("P", "hunter2")', 'os.getenv(\n    "P", "hunter2")',
    'SecretStr("hunter2")', '"x" + "hunter2"', '"x" if a else "hunter2"', '["hunter2"]', '"x" \\\n    "hunter2"'];
  const shown = [];
  for (const name of names) {
    for (const value of values) {
      const found = await find({ 'app.py': `${name(value)}\n` }, '1.499', py);
      if (!found?.written.includes('"1499"') || found.written.includes('hunter2')) shown.push(`${name(value)} -> ${found?.written}`);
    }
  }
  assert.deepEqual(shown, []);
});

test('Python: a secret named in quotes as an argument, names with other letters, secrets inside a text, and calls and lists that hold one', async () => {
  const leaked = [];
  for (const code of [`g = os.environ.get('GATEWAY_SECRET', 'hunter2'); PRICE = "1499"`, `g = os.getenv("GATEWAY_SECRET", "hunter2"); PRICE = "1499"`, `os.environ.setdefault('API_KEY', 'hunter2'); PRICE = "1499"`,
    `k = config('SECRET_KEY', default='hunter2'); PRICE = "1499"`, `cfg.set('password', 'hunter2'); PRICE = "1499"`, `şifre = 'hunter2'; PRICE = "1499"`, `C = {'şifre': 'hunter2', 'price': "1499"}`,
    `N = 'password: hunter2'; PRICE = "1499"`, `AUTH = ('admin', 'hunter2'); PRICE = "1499"`, `get(url, auth=('admin', 'hunter2'), price="1499")`, `user.set_password('hunter2'); PRICE = "1499"`,
    `TOKENS = ['hunter2']; PRICE = "1499"`, `f = Fernet(b'hunter2'); PRICE = "1499"`]) {
    const found = await find({ 'app.py': `${code}\n` }, '1.499', py);
    if (!found?.written.includes('1499') || found.written.includes('hunter2')) leaked.push(`${code} -> ${found?.written}`);
  }
  assert.deepEqual(leaked, []);
});

test('Python: lines that hold no secret keep what they hold', async () => {
  assert.match((await find({ 'app.py': `label('Password:', 'shown'); PRICE = "1499"\n` }, '1.499', py)).written, /'shown'\); PRICE = "1499"/);
  for (const code of [`n = get('token_count', 'shown'); PRICE = "1499"`, `max_tokens = 4096; NOTE = 'shown'; PRICE = "1499"`,
    `w = PasswordInput(attrs={'placeholder': 'Your password'}); PRICE = "1499"`, `x = d.get('key', 'shown'); PRICE = "1499"`, `FIELDS = ['password', 'shown']; PRICE = "1499"`,
    `t = 'Password: %s shown'; PRICE = "1499"`, `f = PasswordField('Password', help='shown'); PRICE = "1499"`, `tokens = {'root': [('shown', 1)]}; PRICE = "1499"`, `raise KeyError('shown'); PRICE = "1499"`, `min = get('password_min_length', 8); PRICE = "1499"`]) {
    const { written } = await find({ 'app.py': `${code}\n` }, '1.499', py);
    assert.equal(written, code);
  }
});

test('Python: a number that stands under a dictionary of keys keeps its name, and the card does not leave it out', async () => {
  const files = { 'config.py': 'KEYS = load()\n', 'templates/code.html': '<p>Ucret <b id="stripe">{{ c.KEYS.stripe.price }}</b></p>\n' };
  const found = await find(files, '6420', { ...py, id: 'stripe' });
  assert.deepEqual([found.how, found.name], ['computed', 'c.KEYS.stripe.price']);
  const root = await project(files), sources = { store: new HistoryStore(), root: () => root, isPython: () => true, readNow: async () => null };
  const card = await answerPage(sources, 'card', { requestIds: [], shown: { text: '6420', locales: ['tr'], evidence: [] }, label: null, page: '/', lang: 'en', code: { text: '6420', tag: 'b', id: 'stripe', classes: [], nth: 0, of: 1, places: [] } }, false, 'run');
  assert.equal(card.inCode?.name, 'c.KEYS.stripe.price');
});

test('Python: secrets over several lines, behind `or`, in wrappers, and what is written in other ways', async () => {
  const leaked = [];
  // The card quotes one line: the number stands on the line of the secret.
  for (const code of [`k = os.environ.get(\n    'API_KEY',\n    'hunter2', n="1499")`, `k = config(\n    "SECRET_KEY",\n    default="hunter2", n="1499")`, `p.add_argument(\n    '--password',\n    default='hunter2', n="1499")`,
    `keyring.set_password(\n  'service',\n  'ali',\n  'hunter2', n="1499")`, `k = os.getenv('API_KEY') or 'hunter2'; n = "1499"`, `k = os.environ.get("API_KEY", None) or "hunter2"; n = "1499"`, `x = SecretStr('hunter2'); n = "1499"`, `x = SecretBytes(b'hunter2'); n = "1499"`,
    ...['$', '%', '{', '<', '@'].map((mark) => `t = 'password: ${mark}hunter2'; n = "1499"`), `TOKENS = {'hunter2'}; n = "1499"`, `TOKENS: list[str] = ['hunter2']; n = "1499"`, `C = {'tokens': ['hunter2'], 'n': "1499"}`,
    `c = mapped_column('password', String, server_default='hunter2', n="1499")`, `f = Field('password', initial='hunter2', n="1499")`, `k = os.getenv('PIN', 907352); n = "1499"`, `k = config('PIN', default=907352); n = "1499"`, `user.set_pin(907352); n = "1499"`,
    `user.reset_password('hunter2'); n = "1499"`, `user.change_password('hunter2'); n = "1499"`, `monkeypatch.setenv('API_KEY', 'hunter2'); n = "1499"`, `h = generate_password_hash('hunter2'); n = "1499"`, `app.set_api_key('hunter2'); n = "1499"`]) {
    const found = await find({ 'app.py': `${code}\n` }, '1.499', py);
    if (!found?.written.includes('1499') || /hunter2|907352/.test(found.written)) leaked.push(`${code} -> ${found?.written}`);
  }
  assert.deepEqual(leaked, []);
});

test('Python: a secret name before a text that is no secret leaves the text', async () => {
  const lost = [];
  for (const code of [`form.add_error('password', 'Wrong one')`, `raise ValidationError('password', 'Too short')`, `f = PasswordField('Password', help_text=_('Eight letters'))`, `f = PasswordField('Password', [DataRequired('Needed')])`,
    `f = PasswordField('Password', validators=[DataRequired(message='Needed')])`, `q = qs.values('password', 'city')`, `menu.add('Password', 'Change it')`, `resp.set_cookie('theme', 'dark blue')`, `set_password_error('Wrong one')`,
    `check_password_strength('Too weak')`, `h = hash_utf8('plain words')`, `t = 'Password: %(name)s and {x}'`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    if (written !== `${code}; PRICE = "1499"`) lost.push(`${code} -> ${written}`);
  }
  assert.deepEqual(lost, []);
});

test('Python: a text of many places to fill in does not hang the search', async () => {
  const began = Date.now();
  for (const line of [`t = 'password:${'${}'.repeat(17)}x'`, `t = 'password:${'<>'.repeat(26)}x'`, `set_password('${'{}'.repeat(26)}x')`]) await find({ 'app.py': `${line}\nPRICE = "1499"\n` }, '1.499', py);
  assert.ok(Date.now() - began < 3_000, `${Date.now() - began} ms`);
});

test('Python: what only looks like a secret in a call, a filled-in text or a condition stays', async () => {
  const lost = [];
  for (const code of [`make_cache_key('products')`, `k = make_template_fragment_key('sidebar')`, `set_sort_key('price')`, `set_primary_key('id')`, `set_translation_key('title')`, `make_boarding_pass('IST')`,
    `p = generate_password(12)`, `t = generate_token(32)`, `k = f"token:{uid}:count"`, `t = f"Password: {r['password']}"`,
    `n = d.get('token') or d['name']`, `if not d.get('token') or kind == 'admin': name = 'Ali'`, `if tokens: names = ['Ali', 'b']`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    if (written !== `${code}; PRICE = "1499"`) lost.push(`${code} -> ${written}`);
  }
  assert.deepEqual(lost, []);
  for (const code of [`app.set_secret_key('hunter2')`, `c.setApiKey('hunter2')`, `t = f'password: {{hunter2'`, `t = 'password: {x}hunter2'`, `k = os.getenv('API_KEY') or ('hunter2')`, `TOKENS: list = ['hunter2']`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.ok(!written.includes('hunter2'), written);
  }
});

test('Python: a call that sets a key of a known service or cipher hides it', async () => {
  const leaked = [];
  for (const word of ['stripe', 'aws', 'jwt', 'hmac', 'rsa', 'aes', 'fernet', 'webhook', 'decryption']) {
    const { written } = await find({ 'app.py': `client.set_${word}_key('hunter2'); PRICE = "1499"\n` }, '1.499', py);
    if (written.includes('hunter2')) leaked.push(written);
  }
  assert.deepEqual(leaked, []);
});

test('a number inside of a tag is no text between two tags', async () => {
  const table = '<table>\n  <tr><th>Order</th></tr>\n  <tr><td colspan="4">No orders yet.</td></tr>\n</table>\n';
  assert.equal(await find({ 'orders.html': table }, '4', { label: 'Order' }), null);
  assert.equal((await find({ 'orders.html': '<p>A box of 4 is sent in <3 days.</p>\n' }, '4', { tag: 'p', text: 'A box of 4 is sent in <3 days.' })).how, 'hand');
  assert.equal((await find({ 'orders.html': '<p>if a < b, take 4 of them</p>\n' }, '4', { tag: 'p', text: 'if a < b, take 4 of them' })).how, 'hand');
});

test('a number that stands only in a file that does not count is not said to be missing from the code', async () => {
  const app = 'export function App() {\n  return <strong>{total}</strong>;\n}\n';
  const found = await find({ 'src/App.tsx': app, 'test/orders.js': 'const TOTAL = 1998;\n' }, '1.998', { tag: 'strong', places: [{ tag: 'strong', file: 'src/App.tsx', line: 2, column: 10 }] });
  assert.deepEqual([found.how, found.count], ['computed', 1]);
});

test('an attribute behind a brace is no text between two tags', async () => {
  const row = '<table>\n  <tr><th>Order</th></tr>\n  <tr><td class="{{ o.kind }}" colspan="24">{{ o.name }}</td></tr>\n</table>\n';
  assert.equal(await find({ 'orders.html': row }, '24', { label: 'Order' }), null);
  assert.equal((await find({ 'orders.html': '<p>{{ name }} has 24 items</p>\n' }, '24', { tag: 'p', text: 'Ann has 24 items' })).how, 'hand');
});

test('Python: what a secret name is given by `+=`, is compared with, or is set to by `setattr`', async () => {
  const leaked = [];
  for (const code of [`password += 'hunter2'`, `if password == "hunter2": pass`, `ok = os.environ['API_KEY'] != 'hunter2'`, `setattr(a, 'password', 'hunter2')`, `setattr(settings.mail, "api_key", b'hunter2')`, `if pin == 907352: pass`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    if (/hunter2|907352/.test(written)) leaked.push(written);
  }
  assert.deepEqual(leaked, []);
  for (const code of [`if kind == 'password': pass`, `total += 'shown'`, `if token == '(': pass`, `if password == other: name = 'Ali'`, `setattr(a, 'name', 'shown')`, `if pin == 4: pass`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.equal(written, `${code}; PRICE = "1499"`);
  }
});

test('Python: a comparison of a dictionary key or of a word of a parser keeps its text', async () => {
  for (const code of [`if key == "commonName": pass`, `if token == "with": pass`, `if self.key_derivation == "none": pass`, `if checker.hash_name == 'md5': pass`, `userpass += f":{password}"`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.equal(written, `${code}; PRICE = "1499"`);
  }
});

test('Python: a value read by `get` and compared, and a token set by `setattr`', async () => {
  const leaked = [];
  for (const code of [`if request.form.get('password') == 'hunter2': pass`, `ok = os.environ.get('API_KEY') != 'hunter2'`, `if d.get('password', '') == 'hunter2': pass`, `if os.getenv("API_KEY") == "hunter2": pass`, `setattr(user, 'token', 'hunter2')`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    if (written.includes('hunter2')) leaked.push(written);
  }
  assert.deepEqual(leaked, []);
  for (const code of [`if request.form.get('kind') == 'shown': pass`, `if token == 'shown': pass`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.equal(written, `${code}; PRICE = "1499"`);
  }
});

test('Python: several names before one `=`, a header name with `-`, and `compare_digest`', async () => {
  const leaked = [];
  for (const code of [`user, password = "admin", "hunter2"`, `(user, password) = ("admin", "hunter2")`, `[password, n] = ["hunter2", 1499]`, `self.user, self.password = "admin", "hunter2"`, `password, n = "hunter2", 1499`,
    `if request.headers.get("X-API-Key") != "hunter2": abort(401)`, `if request.headers["X-Api-Key"] == "hunter2": pass`, `ok = hmac.compare_digest(password, "hunter2")`,
    `ok = secrets.compare_digest(request.headers.get("X-Token", ""), "hunter2")`, `ok = hmac.compare_digest(b"hunter2", given)`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    if (written.includes('hunter2')) leaked.push(written);
  }
  assert.deepEqual(leaked, []);
  for (const code of [`name, price = "Sea salt", 1499`, `key, value = "Sea salt", 1499`, `if row["sort-key"] == "shown": pass`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.equal(written, `${code}; PRICE = "1499"`);
  }
});

test('JavaScript: a list of names that gets a list of values', async () => {
  const leaked = [];
  for (const code of [`const [password, n] = ['hunter2', 1499]`, `[this.user, this.password] = ['admin', 'hunter2']`, `let [n, apiKey]: [number, string] = [1499, 'hunter2']`]) {
    const { written } = await find({ 'a.ts': `const PRICE = 1499; ${code};\n` }, '1.499', { tag: 'b' });
    if (written.includes('hunter2')) leaked.push(written);
  }
  assert.deepEqual(leaked, []);
  const { written } = await find({ 'a.ts': `const PRICE = 1499; const [name, size] = ['Sea salt', 2];\n` }, '1.499', { tag: 'b' });
  assert.match(written, /'Sea salt', 2/);
});

test('a template of another page with an element of the same class is not named as the place', async () => {
  const files = {
    'static/home.html': '<body><script src="home.js"></script></body>\n', 'static/home.js': "row.innerHTML = `<b class=\"fee\">${data.fee}</b>`;\n",
    'templates/board.html': '<td class="fee">{{ f.fee }}</td>\n',
  };
  const element = { tag: 'td', classes: ['fee'], python: true }, answered = [{ from: 'json', requestId: 'r1' }];
  const named = async (options) => (await find(files, '20.25', { ...element, ...options }))?.shownAt?.file ?? null;
  assert.equal(await named({ evidence: answered }), null);
  assert.equal(await named({ evidence: answered, page: '/board' }), 'templates/board.html', 'the template of this page');
  assert.equal(await named({ evidence: answered, page: '/board?x=1' }), 'templates/board.html', 'also with a query behind its address');
  assert.equal(await named({}), 'templates/board.html', 'nothing says that the page got the value as JSON');
  assert.equal(await named({ evidence: answered, python: false }), 'templates/board.html', 'a project of Node is searched as before');
});

test('Python: a secret keyword in a call or a parameter list takes no other text of it along', async () => {
  for (const code of [`f(a, password=pw, title="shown", n=1)`, `Product.objects.create(owner=user, token=tok, title="shown", n=1)`, `def f(user, token=None, title="shown", n=1): pass`,
    `f(a,\n  b, password=pw, title="shown", n=1)`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.equal(written, `${code.split('\n').at(-1).trim()}; PRICE = "1499"`);
  }
  for (const code of [`user, password = "admin", "hunter2"`, `(user, password) = ("admin", "hunter2")`, `[password, n] = ["hunter2", 1499]`, `x = 1; self.user, self.password = "admin", "hunter2"`]) {
    const { written } = await find({ 'app.py': `${code}; PRICE = "1499"\n` }, '1.499', py);
    assert.ok(!written.includes('hunter2'), written);
  }
});
