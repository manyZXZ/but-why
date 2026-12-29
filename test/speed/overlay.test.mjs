import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { startPage } from '../support/overlay.mjs';
import { allowed } from '../support/speed.mjs';

// The collector is played here, so its own time is not in this number.
test('5,000 texts in React: the first line is there 300 ms after Alt goes down', { timeout: 60_000 }, async (t) => {
  const { outputFiles: [{ text: app }] } = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../..', import.meta.url)), loader: 'jsx', contents: `
      import * as React from 'react';
      import { createRoot } from 'react-dom/client';
      const Row = ({ item }) => <tr><td>{item.name}</td><td>{item.stock}</td><td>{item.price}</td><td>Coins: {item.coins}</td></tr>;
      const App = ({ items }) => <table><tbody>{items.map((item) => <Row key={item.id} item={item} />)}</tbody></table>;
      fetch('/api/items').then((response) => response.json()).then(() => {
        const items = Array.from({ length: 1000 }, (_, id) => ({ id: 'item-' + id, name: 'Item ' + id, stock: id * 7 % 90, price: (id * 1.37).toFixed(2), coins: id * 3 }));
        createRoot(document.getElementById('app')).render(<App items={items} />);
      });` },
    bundle: true, write: false, format: 'iife', charset: 'utf8', define: { 'process.env.NODE_ENV': '"development"' },
  });
  const server = await startPage(`<style>td { font-size: 9px; padding: 0 4px; line-height: 10px; }</style><div id="app"></div><script>${app}</script>`,
    { xray: ({ items }) => items.map(() => ({ kind: 'strong', stale: false })) });
  t.after(server.stop);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(server.url);
  await page.waitForFunction(() => document.querySelectorAll('td').length === 4000);

  const times = [];
  for (let run = 0; run < 5; run++) {
    await page.evaluate(() => {
      window.took = new Promise((resolve) => {
        window.addEventListener('keydown', ({ timeStamp }) => {
          const look = () => {
            if (document.querySelector('but-why')?.shadowRoot.querySelector('.marks i')) resolve(performance.now() - timeStamp);
            else requestAnimationFrame(look);
          };
          look();
        }, { once: true });
      });
    });
    await page.keyboard.down('Alt');
    times.push(await page.evaluate(() => window.took));
    await page.keyboard.up('Alt');
    await page.keyboard.press('Shift');                      // else the next press is the second one of two
  }
  assert.equal(server.bodies('xray')[0].items.length, 300);
  const median = times.sort((a, b) => a - b)[2];
  t.diagnostic(`median ${median.toFixed(0)} ms of ${times.map((time) => time.toFixed(0)).join(', ')}`);
  assert.ok(median < allowed(300), `${median} ms`);
});
