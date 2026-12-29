// Run it alone, after the other tests: node --test test/speed/evidence.test.mjs
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { allowed } from '../support/speed.mjs';

const LIMIT_MS = allowed(300);                               // from Alt to the first line
const place = (path) => fileURLToPath(new URL(path, import.meta.url));
let browser, scripts;

before(async () => {
  const bundle = async (options) => (await build({ bundle: true, write: false, format: 'iife', target: 'es2022', logLevel: 'error', ...options })).outputFiles[0].text;
  scripts = [await bundle({ entryPoints: [place('../fixtures/evidence/cases.jsx')], jsx: 'automatic', jsxDev: true, define: { 'process.env.NODE_ENV': '"development"' } }),
    await bundle({ stdin: { contents: 'export * from "./evidence.js"; export { startNet } from "./net.js";', resolveDir: place('../../dist/overlay') }, globalName: 'collector' })];
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
after(async () => { await browser?.close(); });

/** Milliseconds for the evidence of all 300 texts, the median of five presses of Alt. `polls`: so many answers with 1,000 rows, and a time in each address. `own`: with 3 rows each, one for every text. */
async function measure(name, { keys = 'id', coins, polls = 0, own = 0, numbers = false }) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
    await page.goto('http://shop.localhost/');
    await page.evaluate(([wanted, keys, values, numbers]) => {
      const rows = Array.from({ length: 10_000 }, (_, i) => ({ id: numbers ? i + 1 : `r${i}`, name: `Row ${i}`, plan: 'Free', email: `row${i}@example.com`, coins: i % values, level: i % 7, groupId: 7, active: i % 2 === 0,
        createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() }));
      window.data = { rows, keys };
      window.page = wanted;
    }, [name, keys, coins, numbers]);
    for (const content of scripts) await page.addScriptTag({ content });
    await page.waitForFunction(() => document.querySelector('[data-t="299"]')?.firstChild);
    await page.evaluate(async ([count, own]) => {
      let sent = 0;
      const jsonOf = (from, size) => JSON.stringify(window.data.rows.slice(from, from + size)), all = jsonOf(0, 1_000);
      window.fetch = async () => new Response(own ? jsonOf(sent, 3) : all, { headers: { 'content-type': 'application/json', 'x-but-why-request': `poll ${++sent}` } });
      collector.startNet(null);
      while (sent < count) await (await fetch(own ? `/api/own?row=${sent}` : `/api/rows?t=${sent}`)).text();
    }, [polls || own, own]);
    await page.waitForFunction((count) => window.__BUT_WHY_PAGE__.requests.filter(({ json }) => json).length === count, polls || own);
    return await page.evaluate(() => {
      const texts = Array.from({ length: 300 }, (_, i) => document.querySelector(`[data-t="${i}"]`).firstChild), times = [];
      let shown;
      for (let press = 0; press < 5; press++) {
        // The answer is another copy each time, as after a new request. React's state is the same.
        const requests = [...window.__BUT_WHY_PAGE__.requests, { id: 'r', method: 'GET', path: '/api/all', status: 200, clickId: null, label: null, json: structuredClone(window.data.rows) }];
        const start = performance.now();
        collector.beginSearch();
        shown = texts.map((node) => collector.evidenceFor(node, node.data, ['en-US'], requests));
        times.push(performance.now() - start);
      }
      return { ms: times.sort((a, b) => a - b)[2], first: shown[0].evidence[0], cut: shown.some(({ cut }) => cut), most: Math.max(...shown.map(({ evidence }) => evidence.length)) };
    });
  } finally {
    await page.close();
  }
}

// isCut: in a group a small number also stands in the `level` of a thousand rows.
for (const [what, name, options, row, isCut] of [
  ['100 rows with each number', 'Big', { coins: 100 }, 'bound', false],
  ['the same number in every row', 'Big', { coins: 1 }, 'bound', false],
  ['the same number and no keys', 'Big', { coins: 1, keys: 'index' }, 'loose', false],
  ['every row in the group whose key is above the text', 'BigGroup', { coins: 100 }, 'bound', true],
  ['the same number in every row of that group', 'BigGroup', { coins: 1 }, 'bound', true],
  ['the whole list handed to every row', 'BigRows', { coins: 100 }, 'none', false],
  ['ids that are numbers', 'Big', { coins: 100, numbers: true }, 'bound', false],
  ['ids that are numbers and the same number in every row', 'Big', { coins: 1, numbers: true }, 'bound', false],
  ['and 100 polls with the time in the address', 'Big', { coins: 100, polls: 100 }, 'bound', false],
  ['and 299 rows that each asked for their own', 'Big', { coins: 100, own: 299, numbers: true }, 'bound', false],
]) test(`300 texts, 10,000 rows on the page and in the answer, ${what}: less than ${LIMIT_MS} ms`, async (t) => {
  const { ms, first, cut, most } = await measure(name, options);
  t.diagnostic(`${Math.round(ms)} ms, at most ${most} objects per text`);
  assert.deepEqual([first.row, cut], [row, isCut]);
  assert.ok(ms < LIMIT_MS, `${Math.round(ms)} ms`);
});

const NO_REACT_MS = allowed(50);
const words = (row, column) => `<td>${column % 2 ? row * column % 97 : `Word ${row} ${column}`}</td>`;
// `found`: whether the rows are told apart. Above the limit of texts nothing is said about them.
for (const [what, html, found] of [
  ['5,000 rows with 10 columns', () => `<table>${Array.from({ length: 5_000 }, (_, row) => `<tr>${Array.from({ length: 10 }, (_, column) => words(row, column)).join('')}</tr>`).join('')}</table>`, true],
  ['20,000 rows with 10 columns', () => `<table>${Array.from({ length: 20_000 }, (_, row) => `<tr>${Array.from({ length: 10 }, (_, column) => words(row, column)).join('')}</tr>`).join('')}</table>`, false],
  ['300 rows, 400 elements deep', () => '<div>'.repeat(400) + Array.from({ length: 300 }, (_, row) => `<div>Row ${row} <b>5</b></div>`).join('') + '</div>'.repeat(400), true],
  ['400 lists in each other', () => Array.from({ length: 400 }, (_, level) => `<div><p>Row ${level} <b>5</b></p><p>${level}</p>`).join('') + '</div>'.repeat(400), true],
]) test(`the rows of 300 texts without React, ${what}: less than ${NO_REACT_MS} ms`, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(html());
  await page.addScriptTag({ content: scripts[1] });
  const { times, rows } = await page.evaluate(() => {
    const texts = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, ({ data }) => (/^\d+$/.test(data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP)), times = [];
    while (texts.length < 300 && walker.nextNode()) texts.push(walker.currentNode);
    let rows;
    for (let press = 0; press < 5; press++) {
      const start = performance.now();
      collector.beginSearch();
      rows = texts.map((node) => collector.evidenceFor(node, node.data, ['en-US'], []).beside);
      times.push(performance.now() - start);
    }
    return { times: times.sort((a, b) => a - b), rows: rows.filter(Boolean).length };
  });
  t.diagnostic(`${times.map(Math.round).join(', ')} ms, ${rows} rows told apart`);
  assert.equal(rows > 0, found);
  assert.ok(times[2] < NO_REACT_MS, `${Math.round(times[2])} ms`);
});
