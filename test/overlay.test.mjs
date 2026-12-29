import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { card, failedSave, lostWrite, read, startPage } from './support/overlay.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true }); });
after(() => browser?.close());

const TYPES = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick'];
/** The app's own listeners write down what they see. */
const recorder = `<script>
  window.clicks = []; window.keys = [];
  for (const type of ${JSON.stringify(TYPES)}) for (const target of [window, document]) target.addEventListener(type, () => clicks.push(type), true);
  for (const type of ['keydown', 'keyup']) window.addEventListener(type, (event) => keys.push([type, event.key, event.defaultPrevented]));
</script>`;
const shop = `${recorder}<h1>Profile</h1><p>Coins <b id="coins">20</b></p><p id="name">Ada</p><p id="mug">Old mug</p><p id="cached">1,204</p>`;
const kinds = { 20: 'strong', Ada: 'weak', '1,204': 'cache', 'Old mug': 'strong', 41: 'computed', 42: 'candidates' };
const xray = ({ items }) => items.map(({ text }) => ({ kind: kinds[text] ?? 'missing', stale: text === 'Old mug' }));

/**
 * Opens a page in a browser profile of its own. `said`: everything in its console, and every error that nobody handled.
 * `late`: scripts by their address, each held back until `arrive[address]()`. The page need not have loaded then.
 */
async function open(t, body = shop, { answers, headers, head, late, ...options } = {}) {
  const server = await startPage(body, { xray, card: lostWrite, last: failedSave, ...answers }, headers, head);
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 900, height: 700 }, ...options });
  t.after(async () => {
    await context.close();
    await server.stop();
  });
  const page = await context.newPage(), said = [];
  page.setDefaultTimeout(8_000);
  page.on('console', (message) => said.push(`${message.type()}: ${message.text()}`));
  page.on('pageerror', (error) => said.push(`pageerror: ${error}`));
  const arrive = {};
  for (const [address, script] of Object.entries(late ?? {})) {
    const held = new Promise((resolve) => { arrive[address] = resolve; });
    await page.route(`**${address}`, async (route) => {
      await held;
      await route.fulfill({ contentType: 'text/javascript', body: script });
    });
  }
  await page.goto(server.url, { waitUntil: late ? 'commit' : 'load' });
  return { page, server, said, arrive, box: page.locator('but-why'), card: page.locator('but-why .card'), corner: page.locator('but-why .corner'), lines: page.locator('but-why .marks i') };
}

/** Alt+click in the middle of an element, like a hand does it: Playwright's own click would wait for a disabled button. */
async function altClick(page, selector) {
  const { x, y, width, height } = await page.locator(selector).boundingBox();
  await page.keyboard.down('Alt');
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.up('Alt');
}
const clicks = (page) => page.evaluate(() => window.clicks);
/** What the app has heard of the pointer since the last time. */
const heard = async (page) => [...new Set(await page.evaluate(() => window.clicks.splice(0)))];
const whole = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
const gone = (locator) => locator.waitFor({ state: 'detached' });
const nothingOpens = async ({ page, card, box }) => {
  await gone(box);
  await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve); }));
  assert.equal(await card.count(), 0);
};

test('Alt underlines the known values, an old one in yellow, and leaves nothing behind', async (t) => {
  const { page, server, lines, box, said } = await open(t);
  assert.equal(await box.count(), 0);
  await page.keyboard.down('Alt');
  await lines.first().waitFor();
  const looks = await lines.evaluateAll((all) => all.map((line) => {
    const { animationDuration, animationDelay } = getComputedStyle(line);
    return { look: line.className, box: line.getBoundingClientRect().toJSON(), time: parseFloat(animationDuration) + parseFloat(animationDelay) };
  }));
  assert.deepEqual(looks.map(({ look }) => look), ['strong', 'weak', 'stale', 'weak']);
  assert.ok(looks.every(({ time }) => time > 0 && time <= 0.2), 'all lines are there within 200 ms');
  const value = await page.locator('#coins').boundingBox(), [{ box: line }] = looks;
  assert.ok(Math.abs(line.left - value.x) < 1 && Math.abs(line.width - value.width) < 1 && Math.abs(line.top - value.y - value.height) < 4, 'the line is under its value');
  assert.deepEqual(server.bodies('xray')[0].items.map(({ text }) => text), ['Profile', 'Coins', '20', 'Ada', 'Old mug', '1,204']);
  assert.deepEqual(server.bodies('xray')[0].items[0].locales, ['en-US', 'en']);
  await page.keyboard.up('Alt');
  await gone(box);
  assert.deepEqual(said, []);
});

test('at most 300 texts are asked at once', async (t) => {
  const { page, server, lines } = await open(t, `<div style="font-size: 8px">Ada ${'<span>Coins 20</span> '.repeat(200)}</div>`);
  await page.keyboard.down('Alt');
  await lines.first().waitFor();
  assert.equal(server.bodies('xray')[0].items.length, 300);
});

test('a screen reader is told what the corner and the card are', async (t) => {
  const { page } = await open(t);
  await page.keyboard.down('Alt');
  await page.getByRole('status').getByText('"Save", POST /api/items, 500, no write seen').waitFor();
  await page.click('#coins');
  await page.getByRole('dialog', { name: 'Why 20?' }).waitFor();
});

test('with reduced motion the lines are there at once', async (t) => {
  const { page, lines } = await open(t, shop, { reducedMotion: 'reduce' });
  await page.keyboard.down('Alt');
  await lines.first().waitFor();
  assert.equal(await lines.first().evaluate((line) => getComputedStyle(line).animationName), 'none');
});

test('the lines follow the page: it scrolls, a text changes, a text arrives', async (t) => {
  const { page, server, lines } = await open(t, `<div id="list" style="height: 120px; overflow: auto"><p id="coins">20</p><p id="name">Ada</p><div style="height: 900px"></div></div>`);
  await page.keyboard.down('Alt');
  await lines.nth(1).waitFor();
  const top = () => lines.last().evaluate((line) => line.getBoundingClientRect().top);
  const before = await top();
  await page.evaluate(() => { document.getElementById('list').scrollTop = 40; });
  await page.waitForFunction((before) => {
    const all = [...document.querySelector('but-why').shadowRoot.querySelectorAll('.marks i')];
    return all.length === 1 && Math.abs(all[0].getBoundingClientRect().top - before + 40) < 1;      // "20" is scrolled out of the list
  }, before);
  await page.evaluate(() => { document.getElementById('name').textContent = 'Old mug'; });
  await page.locator('but-why .marks .stale').waitFor();
  assert.ok(server.bodies('xray').at(-1).items.some(({ text }) => text === 'Old mug'));
});

test('Alt+click on a value in a link, a button or a disabled button opens the card, and nothing else happens', async (t) => {
  const { page, card } = await open(t, `${recorder}<a id="in-link" href="/file" download>41</a> <button id="in-button">42</button> <button id="in-disabled" disabled>43</button>
    <script>for (const type of ${JSON.stringify(TYPES)}) for (const element of document.querySelectorAll('a, button')) element['on' + type] = () => clicks.push(type + ' on ' + element.id);</script>`);
  const start = page.url(), downloads = [];
  page.on('download', (download) => downloads.push(download));
  for (const [id, text] of [['in-link', '41'], ['in-button', '42'], ['in-disabled', '43']]) {
    await altClick(page, `#${id}`);
    await card.getByRole('heading', { name: `Why ${text}?` }).waitFor();
    await page.keyboard.press('Escape');
    await gone(card);
    await page.keyboard.down('Alt');
    assert.equal(await page.evaluate((id) => document.getElementById(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), id), false);
    await page.keyboard.up('Alt');
  }
  assert.equal(page.url(), start);
  assert.deepEqual(await clicks(page), []);
  assert.deepEqual(downloads, []);
});

test('Alt+click works on a page that never saw Alt go down, because the keyboard was in another window', async (t) => {
  const { page, box, card, lines } = await open(t, `${recorder}<a id="in-link" href="/file" download>41</a> <b id="coins">20</b> <canvas id="board" width="60" height="40"></canvas>`);
  const start = page.url(), downloads = [];
  page.on('download', (download) => downloads.push(download));
  // Playwright's own mouse would press the key too.
  const cdp = await page.context().newCDPSession(page), ALT = 1, CTRL = 2, META = 4, SHIFT = 8;
  const at = async (selector) => {
    const { x, y, width, height } = await page.locator(selector).boundingBox();
    return { x: x + width / 2, y: y + height / 2 };
  };
  const move = async (selector, modifiers) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await at(selector), modifiers });
  const click = async (selector, modifiers) => {
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...await at(selector), modifiers, button: 'left', clickCount: 1 });
  };

  await move('#in-link', ALT);                               // back in the browser with Alt+Tab
  assert.equal(await box.count(), 0);
  await click('#in-link', ALT);
  await card.getByRole('heading', { name: 'Why 41?' }).waitFor();
  await lines.first().waitFor();
  await move('#coins', ALT);
  assert.equal(await lines.count(), 1);
  await click('#coins', ALT);
  await card.getByRole('heading', { name: 'Why 20?' }).waitFor();
  await page.keyboard.up('Alt');                             // the click brought the keyboard here
  await page.locator('but-why .marks .asked').waitFor();
  assert.equal(await lines.count(), 1);

  await click('#in-link', ALT);
  await card.getByRole('heading', { name: 'Why 41?' }).waitFor();
  await page.locator('but-why .marks .strong').waitFor();
  await move('#coins', 0);                                   // Alt went up without a word
  await gone(page.locator('but-why .marks .strong'));
  assert.equal(await card.isVisible(), true);
  assert.deepEqual(await heard(page), []);
  assert.deepEqual([page.url(), downloads.length], [start, 0]);

  await click('#coins', 0);
  await gone(box);
  assert.deepEqual(await heard(page), whole);
  // AltGr is Ctrl+Alt on Windows. On a canvas Alt alone is the app's too.
  for (const [selector, modifiers] of [['#coins', ALT + CTRL], ['#coins', ALT + META], ['#coins', ALT + SHIFT], ['#board', ALT]]) {
    await click(selector, modifiers);
    // On a Mac a click with Ctrl is the one of the right button.
    assert.deepEqual(await heard(page), process.platform === 'darwin' && modifiers & CTRL ? whole.filter((type) => type !== 'click') : whole);
    assert.equal(await box.count(), 0);
  }
});

test('a press on a canvas with Alt held is the app\'s, with the drag and the click that follow; a press beside it is not', async (t) => {
  const { page, lines } = await open(t, `${recorder}<canvas id="board" width="200" height="100"></canvas> <button id="buy">Buy</button> <b id="coins">20</b>`);
  const drag = async (from, to) => {
    await page.hover(from);
    await page.mouse.down();
    await page.hover(to, { position: { x: 5, y: 5 } });
    await page.mouse.up();
    return heard(page);
  };
  await page.keyboard.down('Alt');
  await lines.first().waitFor();
  assert.deepEqual(await drag('#board', '#board'), whole);
  assert.deepEqual(await drag('#board', '#buy'), whole);
  assert.deepEqual(await drag('#buy', '#buy'), []);
  assert.deepEqual(await drag('#buy', '#board'), []);
});

test('a click with Alt or on the card is no click in the app: no request gets its name', async (t) => {
  const { page, card, corner } = await open(t, '<button id="buy">42</button>');
  const poll = () => page.evaluate(async () => {
    await fetch('/api/poll', { method: 'POST' });
    return window.__BUT_WHY_PAGE__.requests.at(-1);
  });
  await altClick(page, '#buy');
  assert.equal((await poll()).clickId, null);
  await card.getByRole('button', { name: 'Copy for AI' }).click();
  assert.equal((await poll()).clickId, null);
  await page.keyboard.down('Alt');
  await corner.getByRole('button').click();
  await page.keyboard.up('Alt');
  assert.equal((await poll()).clickId, null);
  await page.click('#buy');
  assert.equal((await poll()).label, '42');
});

test('a click that no pointer made reaches the app while the tool is on: an access key, a shortcut, Enter, a click of the app itself', async (t) => {
  const { page, card, corner } = await open(t, `<button id="save" accesskey="s">Save</button> <button id="new">New</button> <a id="file" href="/file" download>41</a> <script>
    window.log = [];
    for (const element of document.querySelectorAll('button, a')) element.addEventListener('click', (event) => { if (element.id === 'file') event.preventDefault(); log.push(element.id); });
    document.getElementById('save').addEventListener('click', () => fetch('/api/items', { method: 'POST' }));
    document.addEventListener('keydown', (event) => { if (event.altKey && event.code === 'KeyN') document.getElementById('new').click(); });</script>`);
  const log = async () => {
    await page.waitForFunction(() => window.log.length);
    return page.evaluate(() => window.log.splice(0));
  };
  // The browser finds an access key by its text, and Playwright sends no text while Alt is down.
  const cdp = await page.context().newCDPSession(page), s = { key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: process.platform === 'darwin' ? 3 : 1 };
  await page.keyboard.down('Alt');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: 's', unmodifiedText: 's', ...s });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...s });
  await page.keyboard.up('Alt');
  assert.deepEqual(await log(), ['save']);
  assert.equal(await page.evaluate(() => window.__BUT_WHY_PAGE__.requests.at(-1).label), 'Save');
  await page.keyboard.press('Alt+n');
  assert.deepEqual(await log(), ['new']);

  await page.keyboard.press('Shift');                        // the next press is not the second one of two
  await page.keyboard.press('Alt');
  await page.evaluate(() => document.getElementById('file').click());                        // between two taps on Alt: they lock the mode all the same
  await page.keyboard.press('Alt');
  await corner.getByText('Clicks open the card until you press Esc.').waitFor();
  await page.evaluate(() => document.getElementById('file').click());
  await page.focus('#new');
  await page.keyboard.press('Enter');
  assert.deepEqual(await log(), ['file', 'file', 'new']);
  await page.click('#file');
  await card.getByRole('heading', { name: 'Why 41?' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.log), []);
});

/** A script with which React takes over the whole document. `around`: the tags around its content. */
async function takeover(version, around = ['', '']) {
  const root = fileURLToPath(new URL('..', import.meta.url)), suffix = version === 19 ? '' : `-${version}`;
  const { outputFiles: [{ text }] } = await build({
    stdin: { resolveDir: root, loader: 'jsx', contents: `
      import * as React from 'react';
      import { hydrateRoot } from 'react-dom/client';
      const App = () => {
        const [coins, setCoins] = React.useState(20);
        React.useEffect(() => { window.taken = true; }, []);
        return <html lang="en"><head><link rel="icon" href="data:," /></head><body>${around[0]}<b id="coins">{coins}</b><button id="buy" onClick={() => setCoins(coins - 1)}>Buy</button>${around[1]}</body></html>;
      };
      hydrateRoot(document, <App />);` },
    bundle: true, write: false, format: 'iife', charset: 'utf8', logLevel: 'error', define: { 'process.env.NODE_ENV': '"development"' },
    alias: { react: `${root}/node_modules/react${suffix}`, 'react-dom': `${root}/node_modules/react-dom${suffix}` },
  });
  return text;
}

const served = '<b id="coins">20</b><button id="buy">Buy</button>';

for (const version of [18, 19]) {
  test(`React ${version} takes over the whole page long after it has loaded, with lines and a card on it: it finds what the server wrote`, async (t) => {
    const { page, box, card, lines, said, arrive } = await open(t, `${served}<script type="module">import('/react.js')</script>`, { late: { '/react.js': await takeover(version) } });
    await page.waitForLoadState('load');
    const value = await page.$('#coins');
    await altClick(page, '#coins');
    await card.getByRole('heading', { name: 'Why 20?' }).waitFor();
    await page.keyboard.down('Alt');
    await lines.first().waitFor();
    arrive['/react.js']();
    await page.waitForFunction(() => window.taken);
    assert.equal(await value.evaluate((element) => element.isConnected), true);
    assert.deepEqual(said.filter((line) => !line.includes('React DevTools')), []);
    assert.deepEqual([await lines.count() > 0, await card.isVisible()], [true, true]);
    await page.keyboard.up('Alt');
    await page.keyboard.press('Escape');
    await gone(box);
    await page.click('#buy');
    assert.equal(await page.textContent('#coins'), '19');
  });

  test(`React ${version} takes over the whole page while it is still arriving: the tool waits, then shows what was asked`, async (t) => {
    const { page, box, card, lines, said, arrive } = await open(t, `${served}<script async src="/react.js"></script><script src="/rest.js"></script>`, { late: { '/react.js': await takeover(version), '/rest.js': '' } });
    await page.locator('#buy').waitFor();
    const value = await page.$('#coins');
    await altClick(page, '#coins');
    await page.keyboard.down('Alt');
    assert.equal(await box.count(), 0);
    arrive['/react.js']();
    await page.waitForFunction(() => window.taken);
    await card.getByRole('heading', { name: 'Why 20?' }).waitFor();
    await lines.first().waitFor();
    assert.equal(await page.evaluate(() => document.readyState), 'loading');
    assert.equal(await value.evaluate((element) => element.isConnected), true);
    assert.deepEqual(said.filter((line) => !line.includes('React DevTools')), []);
    assert.equal(await page.locator('html > but-why').count(), 1);
  });
}

for (const version of [18, 19]) for (const [name, open_, attributes] of [['div', '', ' popover="auto"'], ['dialog', ' open', '']]) {
  test(`React ${version} takes over the whole page while a ${name === 'div' ? 'menu' : 'modal dialog'} is open with the card in it: it finds what the server wrote`, async (t) => {
    const script = await takeover(version, [`<${name} id="own"${attributes}${open_}>`, `</${name}>`]);
    const { page, box, card, said, arrive } = await open(t, `<${name} id="own"${attributes}>${served}</${name}><script type="module">import('/react.js')</script>`, { late: { '/react.js': script } });
    await page.waitForLoadState('load');
    await page.evaluate(() => (own.showModal ?? own.showPopover).call(own));
    const value = await page.$('#coins');
    await altClick(page, '#coins');
    await card.getByRole('heading', { name: 'Why 20?' }).waitFor();
    arrive['/react.js']();
    await page.waitForFunction(() => window.taken);
    assert.equal(await value.evaluate((element) => element.isConnected), true);
    assert.deepEqual(said.filter((line) => !line.includes('React DevTools')), []);
    await card.getByRole('button', { name: 'The text for your AI' }).click();
    await card.locator('pre').waitFor();
    await card.getByRole('button', { name: 'Close' }).click();
    await gone(box);
    assert.equal(await page.evaluate(() => own.matches(':popover-open, :modal')), true);
    await page.click('#buy');
    assert.equal(await page.textContent('#coins'), '19');
  });
}

test('Alt and a click before the page has a body: the lines come once the page is there', async (t) => {
  const { page, lines, box, said, arrive } = await open(t, shop, { head: '<script src="/slow.js"></script>', late: { '/slow.js': '' } });
  // The tool runs once the parser is at the script after it. Until there is a body the browser draws no frames to poll by.
  await page.waitForFunction(() => document.querySelector('script[src="/slow.js"]'), null, { polling: 20 });
  assert.equal(await page.evaluate(() => document.body), null);
  await page.keyboard.down('Alt');
  await page.mouse.click(40, 20);
  arrive['/slow.js']();
  await lines.first().waitFor();
  await page.keyboard.up('Alt');
  await gone(box);
  assert.deepEqual(said, []);
});

test('a number in a longer text is asked on its own, and the one under the pointer gets the card', async (t) => {
  const { page, server, card, lines } = await open(t, '<p><span id="text">Coins: 20 of 41</span></p>');
  await page.keyboard.down('Alt');
  await lines.first().waitFor();
  assert.deepEqual(server.bodies('xray')[0].items.map(({ text }) => text), ['Coins: 20 of 41', '20', '41']);
  const [line, text] = [await lines.first().boundingBox(), await page.locator('#text').boundingBox()];
  assert.equal(await lines.count(), 1);
  assert.ok(line.x > text.x + 30 && line.width < 25, 'only the number is underlined');
  await page.mouse.click(line.x + line.width / 2, line.y - 6);
  await card.getByRole('heading', { name: 'Why 20?' }).waitFor();
  const [question] = server.bodies('card');
  assert.deepEqual([question.shown.text, question.page, question.lang, question.requestIds], ['20', '/', 'en', ['page']]);
});

test('the last action in the corner opens the error text and the code line', async (t) => {
  const { page, server, card, corner } = await open(t);
  await page.keyboard.down('Alt');
  await corner.getByText('"Save", POST /api/items, 500, no write seen').click();
  await page.keyboard.up('Alt');
  await card.getByRole('heading', { name: 'Not saved: the request returned 500, I saw no write.' }).waitFor();
  assert.match(await card.innerText(), /null value in column "name" of relation "items" violates not-null constraint \(app\/api\/items\/route\.ts:14\)/);
  const [{ page: address, requestIds }] = server.bodies('last');
  assert.deepEqual([await clicks(page), address, requestIds], [[], '/', ['page']], 'the collector hides the secrets of these requests');
});

for (const [locale, running, failed] of [['en-US', 'still running', 'no answer'], ['tr-TR', 'sürüyor', 'cevap gelmedi']]) {
  test(`a click whose request has no answer stands in the corner, with nothing to open: ${running}, then ${failed}`, async (t) => {
    const { page, server, corner } = await open(t, `<script>const control = new AbortController();</script>
      <button id="save" onclick="fetch('/api/never', { method: 'POST', signal: control.signal }).catch(() => {})">Save</button>`, { locale });
    await page.click('#save');
    await page.keyboard.down('Alt');
    await corner.getByText(`"Save", POST /api/never, ${running}`).waitFor();
    await page.evaluate(() => control.abort());              // nothing on the page changes
    await corner.getByText(`"Save", POST /api/never, ${failed}`).waitFor();
    assert.deepEqual([await corner.getByRole('button').count(), await corner.locator('.dot').count(), server.bodies('last').length], [0, 0, 0]);
  });
}

test('the corner asks for the last action once its request is answered, also when nothing on the page changes', async (t) => {
  const { page, server, corner } = await open(t, '<button id="save" onclick="fetch(\'/api/items\', { method: \'POST\' })">Save</button>');
  let answer;
  const wanted = new Promise((resolve) => { answer = resolve; });
  await page.route('**/api/items', async (route) => {
    await wanted;
    await route.continue();
  });
  await page.click('#save');
  await page.keyboard.down('Alt');
  await corner.getByText('"Save", POST /api/items, still running').waitFor();
  assert.equal(server.bodies('last').length, 0);
  answer();
  await corner.getByText('"Save", POST /api/items, 500, no write seen').waitFor();
});

test('an answer from a server without the tool is an answer', async (t) => {
  const { page, corner } = await open(t, '<button id="save" onclick="fetch(\'/api/elsewhere\', { method: \'POST\' })">Save</button>');
  await page.route('**/api/elsewhere', (route) => route.fulfill({ body: '{}' }));
  await Promise.all([page.waitForResponse('**/api/elsewhere'), page.click('#save')]);
  await page.keyboard.down('Alt');
  await corner.getByText('"Save", POST /api/items, 500, no write seen').waitFor();        // what the collector knows
});

test('the copied text is the text that the card shows', async (t) => {
  const { page, card, said } = await open(t, `${shop}<textarea id="paste"></textarea>`, { permissions: ['clipboard-read', 'clipboard-write'] });
  await altClick(page, '#coins');
  await card.getByRole('button', { name: 'Copy for AI' }).click();
  await card.getByRole('button', { name: 'Copied' }).waitFor();
  const shown = await card.locator('pre').textContent();
  assert.match(shown, /^Value on screen: 20 \(page \/, next to "Coins"\)\nSource: users\.coins, id = u1 \(strong match\)\n/);
  assert.ok(await card.locator('pre').isVisible());
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'), shown);
  await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
  await card.getByRole('button', { name: 'The text for your AI' }).click();
  assert.equal(await card.locator('pre').isVisible(), false);
  assert.deepEqual([await clicks(page), said], [[], []]);
});

test('a page that forbids the clipboard: the text is copied all the same', async (t) => {
  const { page, card } = await open(t, `${shop}<textarea id="paste"></textarea><script>document.addEventListener('copy', (event) => { event.preventDefault(); event.clipboardData.setData('text/plain', 'the app'); });</script>`, { headers: { 'permissions-policy': 'clipboard-write=()' } });
  assert.equal(await page.evaluate(() => document.featurePolicy.allowsFeature('clipboard-write')), false);
  await altClick(page, '#coins');
  await card.getByRole('button', { name: 'Copy for AI' }).click();
  await card.getByRole('button', { name: 'Copied' }).waitFor();
  const shown = await card.locator('pre').textContent();
  await page.focus('#paste');
  await page.keyboard.press('ControlOrMeta+V');
  assert.equal(await page.inputValue('#paste'), shown);
});

test('a browser that copies nothing at all: the button says so, and the text is there to be copied by hand', async (t) => {
  for (const [locale, copy, sentence] of [['en-US', 'Copy for AI', 'The browser did not allow it'], ['tr-TR', 'AI için kopyala', 'Tarayıcı izin vermedi']]) {
    const { page, card } = await open(t, `${shop}<script>document.execCommand = () => false;</script>`, { locale, headers: { 'permissions-policy': 'clipboard-write=()' } });
    await altClick(page, '#coins');
    await card.getByRole('button', { name: copy }).click();
    await card.getByRole('button', { name: sentence, exact: true }).waitFor();
    assert.ok(await card.locator('pre').isVisible());
  }
});

test('choosing a candidate loads its card', async (t) => {
  const place = (request) => [request, 'app/api/me/route.ts', 9, 5];
  const { page, server, card } = await open(t, shop, { answers: { card: (question) => question.choice === undefined
    ? card2(question, [read('users', 'u1', 'coins', 20, place('me'), 7), read('users', 'u2', 'coins', 20, place('list'), 8)]) : lostWrite(question) } });
  await altClick(page, '#coins');
  await card.getByRole('button', { name: 'users table, id = u2, coins column' }).click();
  await card.getByRole('heading', { name: 'Likely cause: lost write' }).waitFor();
  const [first, second] = server.bodies('card');
  assert.equal(second.choice, 8);
  assert.deepEqual({ ...second, choice: undefined }, { ...first, choice: undefined });
  assert.deepEqual(await clicks(page), []);
});
const card2 = (question, reads) => card(question, { kind: 'candidates', reads });

test('Alt twice locks the mode, Esc ends it; a held key does not lock; a blur ends the mode; the app\'s menu key does nothing', async (t) => {
  const { page, card, box, corner } = await open(t);
  for (let i = 0; i < 10; i++) await page.keyboard.down('Alt');
  await corner.waitFor();
  await page.keyboard.up('Alt');
  await gone(box);
  assert.deepEqual(await page.evaluate(() => keys), [...Array(10).fill(['keydown', 'Alt', true]), ['keyup', 'Alt', true]]);

  await page.keyboard.press('Shift');                        // the next press is not the second one of two
  await page.keyboard.press('Alt');
  await page.keyboard.press('Alt');
  await corner.getByText('Clicks open the card until you press Esc.').waitFor();
  await page.click('#coins');
  await card.waitFor();
  assert.deepEqual(await clicks(page), []);
  await page.evaluate(() => { keys.length = 0; });
  await page.keyboard.press('Escape');
  await gone(card);
  assert.equal(await corner.count(), 1);
  await page.keyboard.press('Escape');
  await gone(box);
  assert.deepEqual(await page.evaluate(() => keys), []);
  await page.click('#coins');
  assert.deepEqual([...new Set(await clicks(page))], ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);

  for (const [target, type] of [['window', 'blur'], ['document', 'visibilitychange']]) {
    await page.keyboard.down('Alt');
    await corner.waitFor();
    await page.evaluate(([target, type]) => window[target].dispatchEvent(new Event(type)), [target, type]);
    await gone(box);
    await page.keyboard.up('Alt');
  }
  await page.evaluate(() => { keys.length = 0; });
  await page.keyboard.press('AltGraph');
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => keys.map(([type, key, prevented]) => [type, key, prevented])),
    [['keydown', 'AltGraph', false], ['keyup', 'AltGraph', false], ['keydown', 'Escape', false], ['keyup', 'Escape', false]]);
});

test('Esc closes the card and leaves the dialog under it open, with its text', async (t) => {
  const { page, card } = await open(t, `<dialog id="own"><b id="coins">20</b><input id="field"></dialog><div id="made" role="dialog">42</div><script>
    own.showModal();
    for (const target of [window, document]) for (const type of ['keydown', 'keyup']) target.addEventListener(type, (event) => { if (event.key === 'Escape') made.hidden = true; }, true);</script>`);
  await page.fill('#field', 'half a sentence');
  await altClick(page, '#coins');
  await card.waitFor();
  await page.keyboard.press('Escape');
  await gone(card);
  const state = () => page.evaluate(() => [own.open, made.hidden, field.value, document.activeElement.id]);
  assert.deepEqual(await state(), [true, false, 'half a sentence', 'field']);
  await page.keyboard.press('Escape');
  assert.deepEqual((await state()).slice(0, 2), [false, true]);
});

test('a covered text opens nothing, a form field keeps its focus and says why', async (t) => {
  const one = await open(t, `<div style="position: relative; width: 200px"><b id="under">20</b><div style="position: absolute; inset: 0; background: white"></div></div>
    <p style="pointer-events: none"><span id="off">42</span></p><input id="field" value="41">`);
  const { page, server, card } = one;
  await altClick(page, '#under');
  await nothingOpens(one);
  assert.deepEqual(server.bodies('card'), []);
  assert.deepEqual(server.bodies('xray')[0].items.map(({ text }) => text), ['42']);
  await altClick(page, '#off');
  await card.getByRole('heading', { name: 'Why 42?' }).waitFor();
  await page.keyboard.press('Escape');
  await page.focus('#field');
  await altClick(page, '#field');
  await card.getByText('I do not look at form fields: the value here may not be saved yet.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'field');
  assert.equal(server.bodies('card').length, 1);
});

test('a Turkish browser gets the Turkish card, every other one the English card', async (t) => {
  const [turkish, german] = [await open(t, shop, { locale: 'tr-TR' }), await open(t, shop, { locale: 'de-DE' })];
  for (const { page, card } of [turkish, german]) {
    await altClick(page, '#coins');
    await card.locator('pre').waitFor({ state: 'attached' });
  }
  assert.match(await turkish.card.innerText(), /^Neden 20\?\nKaynak\nusers tablosu, id = u1, coins sütunu \(güçlü eşleşme\)\n[^]*AI için kopyala$/);
  assert.match(await german.card.innerText(), /^Why 20\?\nSource\nusers table, id = u1, coins column \(strong match\)\n[^]*Copy for AI$/);
  assert.deepEqual([turkish, german].map(({ server }) => server.bodies('card')[0].lang), ['tr', 'en']);
  const buttons = ({ card }) => card.getByRole('button').evaluateAll((all) => all.map((button) => button.ariaLabel ?? button.textContent));
  assert.deepEqual(await buttons(turkish), ['Kapat', 'AI\'a gidecek metin', 'AI için kopyala']);
  assert.deepEqual(await buttons(german), ['Close', 'The text for your AI', 'Copy for AI']);
  await turkish.card.getByRole('button', { name: 'AI için kopyala' }).click();
  await turkish.card.getByRole('button', { name: 'Kopyalandı' }).waitFor();
});

test('a dialog that listens on the document first stays open, with its text and focus', async (t) => {
  const { page, card } = await open(t, `<div id="made" role="dialog"><b id="coins">20</b><input id="field"></div><script>
    const outside = (event) => { if (!made.contains(event.target)) made.hidden = true; };
    for (const type of ['pointerdown', 'mousedown', 'click', 'focusin']) document.addEventListener(type, outside, true);</script>`);
  await page.fill('#field', 'half a sentence');
  await altClick(page, '#coins');
  await card.getByRole('button', { name: 'The text for your AI' }).click();
  await card.locator('pre').waitFor();
  await page.keyboard.type(' more');
  await card.getByRole('button', { name: 'Close' }).click();
  await gone(card);
  assert.deepEqual(await page.evaluate(() => [made.hidden, field.value, document.activeElement.id]), [false, 'half a sentence more', 'field']);
  await page.mouse.click(600, 600);
  assert.equal(await page.evaluate(() => made.hidden), true);
});

test('over a modal dialog that cuts off and moves what is in it, the whole card can be seen and used', async (t) => {
  const { page, card } = await open(t, `<dialog id="own" style="width: 160px; height: 90px; overflow: hidden; transform: translateX(-40px) scale(.9)"><b id="coins">20</b></dialog><script>own.showModal();</script>`);
  await altClick(page, '#coins');
  await card.locator('.copy').waitFor();
  await card.evaluate((it) => Promise.all(it.getAnimations().map(({ finished }) => finished)));    // it moves up while it opens
  const { x, y, width, height } = await card.boundingBox();
  assert.ok(width === 380 && x >= 12 && y >= 12 && x + width <= 888 && y + height <= 688, `${x} ${y} ${width} ${height}`);
  const corners = [[4, 12], [width - 4, 12], [12, height - 4], [width - 12, height - 4]].map(([right, down]) => [x + right, y + down]);
  assert.deepEqual(await page.evaluate((all) => all.map(([x, y]) => document.elementFromPoint(x, y).localName), corners), Array(4).fill('but-why'));
  await card.getByRole('button', { name: 'The text for your AI' }).click();
  await card.locator('pre').waitFor();
  await card.getByRole('button', { name: 'Close' }).click();
  await gone(card);
  assert.equal(await page.evaluate(() => own.open), true);
});

test('a dialog that opens or closes while the tool is on: the box stays where it can be seen and clicked', async (t) => {
  const { page, card, corner } = await open(t, '<b id="coins">20</b><dialog id="own" style="width: 300px">Sure? <b>42</b></dialog>');
  await page.keyboard.press('Alt');
  await page.keyboard.press('Alt');
  await corner.waitFor();
  await page.evaluate(() => own.showModal());
  await page.locator('dialog > but-why').waitFor();
  await corner.getByRole('button').click();
  await card.waitFor();
  await page.evaluate(() => own.close());
  await page.locator('body > but-why').waitFor();
  await card.getByRole('button', { name: 'Close' }).click();
  await gone(card);
  await page.evaluate(() => { for (const element of document.body.children) element.inert = true; });      // what a dialog library does to everything beside its dialog
  await corner.getByRole('button').click();
  await card.waitFor();
});

/** Two menus, the second one opened from the first and before it in the document, and a message that no click closes. */
const menus = `<div id="more" popover style="width: 200px">Level <b id="level">42</b></div>
  <button id="open" popovertarget="menu">Menu</button><div id="menu" popover style="width: 200px; margin-top: 200px">Coins <b id="coins">20</b> <button popovertarget="more">More</button></div>`;
const opened = (page) => page.evaluate(() => [...document.querySelectorAll('div:popover-open')].map(({ id }) => id));

test('a click in the card leaves the open menus of the page open, and the card stays when they close', async (t) => {
  const { page, card, corner } = await open(t, menus);
  await page.click('#open');
  await page.click('#menu button');
  for (const press of ['The text for your AI', 'Close']) {
    await altClick(page, '#level');
    await card.getByRole('button', { name: press }).click();
    assert.deepEqual(await opened(page), ['more', 'menu']);
  }
  await altClick(page, '#level');
  await card.waitFor();
  await page.keyboard.press('Escape');
  await gone(card);
  assert.deepEqual(await opened(page), ['more', 'menu']);

  await page.keyboard.down('Alt');
  await corner.getByRole('button').click();
  await page.keyboard.up('Alt');
  await card.waitFor();
  assert.deepEqual(await opened(page), ['more', 'menu']);
  await page.evaluate(() => document.getElementById('menu').hidePopover());                  // closes the other one too
  await page.locator('body > but-why').waitFor();
  await card.getByRole('button', { name: 'The text for your AI' }).click();
  await card.locator('pre').waitFor();
});

test('a menu that opens while the mode is locked gets its lines, though nothing in the document changes', async (t) => {
  const { page, corner, lines } = await open(t, menus);
  await page.focus('#open');
  await page.keyboard.press('Alt');
  await page.keyboard.press('Alt');
  await corner.waitFor();
  assert.equal(await lines.count(), 0);
  await page.keyboard.press('Enter');
  await lines.first().waitFor();
  await corner.getByRole('button').click();
  assert.deepEqual(await opened(page), ['menu']);
});

test('a message that no click closes does not get the box: neither alone nor beside a modal dialog, where it could not be clicked', async (t) => {
  const { page, box, card } = await open(t, `<div id="message" popover="manual" style="margin-top: 0">Saved</div><b id="coins">20</b><dialog id="own"><b id="level">42</b></dialog><script>message.showPopover();</script>`);
  await altClick(page, '#coins');
  await card.waitFor();
  assert.equal(await page.locator('body > but-why').count(), 1);
  await page.evaluate(() => own.showModal());
  await altClick(page, '#level');
  await card.getByRole('button', { name: 'Close' }).click();
  await gone(box);
});

test('an older answer that comes late does not replace what was clicked since', async (t) => {
  let release;
  const { page, server, card } = await open(t, `${shop}<input id="field" value="41" style="margin-top: 300px">`, { answers: { card: (question) => new Promise((resolve) => { release = () => resolve(lostWrite(question)); }) } });
  await altClick(page, '#coins');
  await card.getByRole('heading', { name: 'Looking for the source.' }).waitFor();
  await altClick(page, '#field');
  await card.getByRole('heading', { name: 'I do not look at form fields' }).waitFor();
  release();
  await page.evaluate(() => fetch('/api/done'));
  assert.match(await card.innerText(), /^I do not look at form fields/);
  assert.equal(server.bodies('card').length, 1);
});

test('the page\'s CSS does not change the card, the card\'s CSS does not change the page, a strict policy blocks nothing', async (t) => {
  const loud = `<style>* { font: 30px serif !important; letter-spacing: 4px; text-transform: uppercase; box-sizing: content-box !important; padding: 9px; color: red !important; }
    html { direction: rtl; } but-why { display: none !important; opacity: .1 !important; position: static !important; } button { background: lime !important; } .card, .marks { display: none; }</style>`;
  const still = { reducedMotion: 'reduce' };
  const pages = [await open(t, shop, still), await open(t, loud + shop, still), await open(t, shop, { ...still, headers: { 'content-security-policy': "default-src 'none'; img-src data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; style-src 'none'; require-trusted-types-for 'script'" } })];
  const looks = [];
  for (const { page, card, said } of pages) {
    const look = () => page.evaluate(() => [...document.querySelectorAll('h1, p, b')].map((element) => [element.getBoundingClientRect().toJSON(), getComputedStyle(element).cssText, getComputedStyle(element).font, getComputedStyle(element).color]));
    const before = await look();
    await altClick(page, '#coins');
    await card.locator('.copy').waitFor();
    assert.deepEqual(await look(), before);
    looks.push(await card.evaluate((card) => [card, ...card.querySelectorAll('*')].map((element) => {
      const { font, color, backgroundColor, letterSpacing, textTransform, direction, opacity, padding } = getComputedStyle(element), { width, height } = element.getBoundingClientRect();
      return [element.localName, Math.round(width), Math.round(height), font, color, backgroundColor, letterSpacing, textTransform, direction, opacity, padding].join(' ');
    })));
    assert.deepEqual(said, []);
  }
  assert.ok(looks[0].length > 20);
  assert.deepEqual(looks[1], looks[0]);
  assert.deepEqual(looks[2], looks[0]);
});

test('a click beside the card closes it and goes to the app', async (t) => {
  const { page, card, box } = await open(t);
  await altClick(page, '#coins');
  await card.waitFor();
  await page.mouse.click(700, 650);
  await gone(box);
  assert.deepEqual([...new Set(await clicks(page))], ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
});

test('the first error in the overlay takes it away without a word', async (t) => {
  const { page, box, said } = await open(t, shop, { answers: { xray: () => [null] } });
  await page.keyboard.down('Alt');
  await gone(box);
  await page.waitForFunction(() => !document.querySelector('but-why'));
  await page.keyboard.up('Alt');
  await altClick(page, '#coins');
  assert.equal(await box.count(), 0);
  assert.deepEqual(await page.evaluate(() => keys.at(-1)), ['keyup', 'Alt', false]);
  assert.ok((await clicks(page)).includes('click'));
  assert.deepEqual(said, []);
});

test('a collector that is gone or fails is no error of the page: the card says so, and the tool stays', async (t) => {
  const errors = [{ error: 'Error: connect ECONNREFUSED 127.0.0.1:4096', why: 'gone' }, { error: 'TypeError: x is not a function' }];
  const { page, server, card, said } = await open(t, shop, { answers: { card: (question) => errors.shift() ?? lostWrite(question) } });
  await page.route('**/__but-why/api/*', (route) => route.abort());
  await altClick(page, '#coins');
  await card.getByText('But Why does not answer. Is your app still running with it?').waitFor();
  await page.unroute('**/__but-why/api/*');
  for (const title of ['Your app cannot reach the but-why command that started it.', 'But Why could not answer: TypeError: x is not a function', 'Why 20?']) {
    await page.keyboard.press('Escape');
    await altClick(page, '#coins');
    await card.getByRole('heading', { name: title }).waitFor();
  }
  assert.equal(server.bodies('card').length, 3);
  assert.ok(said.every((line) => !line.startsWith('pageerror')));
});
