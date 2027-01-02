import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { installSets, makeFixture } from '../../scripts/fixture.mjs';
import { askAi, untasked } from '../support/ai.mjs';
import { hasEnded, stopTree, until } from '../support/app.mjs';
import { pressCtrlC, startInTerminal } from '../support/console.mjs';
import { noMongo, startMongo } from '../support/mongo.mjs';
import { freePort } from '../support/postgres.mjs';
import { allowed } from '../support/speed.mjs';
import { temporary } from '../support/temporary.mjs';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const windows = process.platform === 'win32';

let mongo, alone, browser;
before(async () => {
  if (noMongo) return;
  await installSets('mongoose8', 'mongoose9');
  [mongo, alone, browser] = await Promise.all([startMongo(), startMongo({ isAlone: true }), chromium.launch({ channel: 'chrome' })]);
});
after(() => Promise.all([browser?.close(), mongo?.stop(), alone?.stop()]));

// ---- The app

const answers = (port) => new Promise((resolve) => {
  const socket = net.connect(port, 'localhost').on('connect', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
});

/** The bot and its panel with the packages of this set, a database of its own and a temp folder of its own, so that it finds no other collector. */
async function startPanel(set, { watched = true, on = mongo } = {}) {
  const undo = [], stop = async () => { for (const step of undo.splice(0).reverse()) await step(); };
  const removeLater = (place) => undo.push(() => rm(place, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }));
  try {
    const folder = await makeFixture('mongo', set);
    removeLater(folder);
    const temp = await mkdtemp(path.join(temporary, 'bw-panel-'));
    removeLater(temp);
    const name = `panel_${set}${watched ? '' : '_alone'}`, [port, web] = await Promise.all([freePort(), freePort()]);
    const env = { ...process.env, NODE_OPTIONS: '', NODE_ENV: '', TEMP: temp, TMP: temp, TMPDIR: temp, LC_ALL: 'en_US.UTF-8', NO_COLOR: '1',
      PANEL_PAUSE: path.join(temp, 'waiting'), MONGO_URL: on.url(name), PORT: String(port), WEB_PORT: String(web) };
    const child = watched ? startInTerminal(`"${process.execPath}" "${cli}" npm run dev`, { cwd: folder, env })
      : spawn('npm run dev', { cwd: folder, env, shell: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    undo.push(() => stopTree(child));
    const output = [];
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part) => output.push(part));
    const lines = () => output.join('').split(/\r?\n/), says = (text) => until(() => {
      if (child.exitCode !== null) throw new Error(`It ended with ${child.exitCode}`);
      return lines().some((line) => line.includes(text));
    }, `"${text}"`, allowed(60_000)).catch((error) => { throw new Error(`${error.message}:\n${output.join('')}`); });
    await Promise.all([says('[bot] API is ready'), says('ready in')]);
    /** The place of the line that ends with this mark, somewhere in src/. */
    const files = readdirSync(path.join(folder, 'src'), { recursive: true }).filter((file) => file.endsWith('.ts')).map((file) => `src/${file.replaceAll('\\', '/')}`);
    const site = (mark) => {
      const found = files.flatMap((file) => readFileSync(path.join(folder, file), 'utf8').split('\n').flatMap((text, index) => (text.endsWith(`// ${mark}`) ? `${file}:${index + 1}` : [])));
      assert.equal(found.length, 1, `one line with "// ${mark}"`);
      return found[0];
    };
    const db = on.db(name);
    return { site, stop, child, isAlone: on === alone, folder, env, port, web, db, lines, page: `http://localhost:${web}`,
      async afterRead(step) {
        await until(() => existsSync(env.PANEL_PAUSE), 'the read before the slow call');
        try {
          await step();
        } finally {
          await rm(env.PANEL_PAUSE);
        }
      },
      idOf: async (collection, filter) => String((await db.collection(collection).findOne(filter))._id),
      /** An event of Discord. What it writes belongs to no request. */
      async event(event, payload) {
        const gateway = `http://127.0.0.1:${port}/gateway`;
        await fetch(gateway, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: event, payload }) });
        await fetch(`${gateway}/settled`);
      } };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** What the API answers to a list of calls, one after the other and some at the same time. Ids and times differ from run to run. */
async function callAll({ port }) {
  const said = [], call = async (method, address, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${address}`, { method, ...(method === 'POST' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }) });
    const { headers, status } = response, text = (await response.text()).replace(/"[\da-f]{24}"/g, '"id"').replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"time"');
    return `${method} ${address}: ${status} ${headers.get('content-type')} ${text}`;
  };
  for (const step of [['GET', 'guild?guild=g20'], ['GET', 'guild?guild=nobody'], ['POST', 'guild/prefix?guild=g20', { prefix: '?' }], ['POST', 'guild/prefix?guild=g20', { prefix: 'too long' }], ['POST', 'guild/language?guild=g20', { language: 'tr' }],
    ['POST', 'guild/channel?guild=g20', { channel: 'lounge' }], ['GET', 'guild?guild=g20'], ['POST', 'guild/warn?guild=g20', { warning: 'no id' }], ['POST', 'guild/prefix?guild=nobody', { prefix: '?' }], ['POST', 'guild/language?guild=nobody', { language: 'tr' }],
    ['POST', 'user/daily?user=u20'], ['POST', 'user/daily?user=nobody'], ['POST', 'user/gift?user=u20', { to: 'nobody' }], ['POST', 'user/gift?user=u20', { to: 'u19' }], ['POST', 'user/title?user=u20', { title: 'Newcomer' }], ['GET', 'user?user=u20'], ['GET', 'user?user=u19']]) said.push(await call(...step));
  return [...said, ...await Promise.all(Array.from({ length: 20 }, (_, index) => call('GET', `user?user=u${index % 2 ? 20 : 19}`)))];
}

// ---- The person

/** Opens a page in a browser profile of its own. The test fails if anything stands in its console. */
async function open(t, app, address) {
  const context = await browser.newContext({ locale: 'en-US' }), said = [];
  context.on('weberror', (error) => said.push(String(error.error())));
  context.on('console', (message) => {
    const { url } = message.location();
    // The example has no icon, and Chrome asks for one.
    if (['warning', 'error'].includes(message.type()) && !url.endsWith('/favicon.ico')) said.push(`${message.text()} ${url}`);
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(said, [], 'the console of the page');
  });
  const page = await context.newPage();
  await page.goto(app.page + address);
  return page;
}

const value = (page, name) => page.getByTestId(name);
const shows = (page, name, text) => value(page, name).getByText(text, { exact: true }).waitFor();
const answerTo = (page, line) => page.waitForResponse((response) => `${response.request().method()} ${new URL(response.url()).pathname}` === line);

/** Clicks a button, somewhere on the page or in a part of it, and waits for the answers to what it sends. */
async function press(page, name, requests, part = page) {
  const got = Promise.all(requests.map((line) => answerTo(page, line)));
  await part.getByRole('button', { name, exact: true }).click();
  await got;
}

/** Clicks the first button, and the second one when the first request has read and waits. */
async function pressBoth(page, app, [first, slow], [second, fast], again) {
  const answered = answerTo(page, slow);
  await press(page, first, []);
  await app.afterRead(() => press(page, second, [fast, again]));
  await answered;
}

/** What the open card says, without the times. */
async function read(page) {
  const card = page.locator('but-why .card');
  await card.getByRole('button', { name: 'Copy for AI' }).waitFor();
  const said = await card.evaluate((element) => ({
    title: element.querySelector('h2').textContent,
    lines: [...element.querySelectorAll('dt')].map((name) => [name.textContent, name.nextElementSibling.textContent]),
    notes: [...element.querySelectorAll('.body > p')].map(({ textContent }) => textContent),
    causes: [...element.querySelectorAll('.cause')].map((cause) => [...cause.children].map(({ textContent }) => textContent).filter(Boolean)),
    prompt: element.querySelector('pre').textContent,
  }));
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  return { ...said, lines: said.lines.map(([name, text]) => [name, text.replace(/(^|, )(?:just now|\d+ (?:s|min) ago), /, '$1')]) };
}

/** Alt+click on a text: what the card says, and in `source` the data behind it. */
async function ask(page, target) {
  await target.filter({ hasText: /\S/ }).waitFor();
  const text = (await target.textContent()).trim(), card = page.locator('but-why .card');
  await target.scrollIntoViewIfNeeded();
  const { x, y } = await target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  });
  const answer = page.waitForResponse((response) => new URL(response.url()).pathname === '/__but-why/api/card');
  await page.keyboard.down('Alt');
  await page.mouse.click(x, y);
  await page.keyboard.up('Alt');
  const { source } = await (await answer).json();
  await card.getByRole('heading', { name: `Why ${text}?` }).waitFor();
  return { ...await read(page), source };
}

/** What the corner says about the last action. */
async function askLast(page) {
  await page.keyboard.down('Alt');
  await page.locator('but-why .corner button').click();
  const card = await read(page);
  await page.keyboard.up('Alt');
  return card;
}

const CONFIRM = 'Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.', FIND = 'Task: Find the cause in the code, then fix it. Do not touch unrelated code.';
const words = ({ source, ...card }) => card;
const noCause = (card, what) => assert.deepEqual(card.causes, [], `${what} is healthy:\n${card.title}\n${card.prompt}`);

/** The history in the text for the AI, its columns as wide as they have to be. */
function table(...rows) {
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd((widths[column] ?? 0) + 2)).join('')}`.trimEnd());
}

// ---- What the person does, and what the card has to say

const bugs = {
  async 'a lost write through save(): Buy writes back what it read before the reward came'(t, app) {
    const page = await open(t, app, '/user?user=u2'), id = await app.idOf('users', { userId: 'u2' });
    await shows(page, 'coins', '50');
    await pressBoth(page, app, ['Buy', 'POST /api/user/buy'], ['Daily reward', 'POST /api/user/daily'], 'GET /api/user');
    await shows(page, 'coins', '20');
    // Weak, because the answer to Buy has the number too, and without React nobody can tell which of the two the page shows.
    const [buy, readBuy, daily, seed, me] = ['WRITE:buy', 'READ:buy', 'WRITE:daily', 'WRITE:seed-users', 'READ:user'].map(app.site);
    const card = await ask(page, value(page, 'coins'));
    assert.deepEqual(words(card), {
      title: 'Why 20?',
      lines: [['Source', `users collection, _id = ${id}, coins field (weak match)`], ['Read', `GET /api/user, ${me}`], ['Written', `"Buy", ${buy}`], ['Before', `150, "Daily reward", ${daily}`]],
      notes: [],
      causes: [['Likely cause: lost write', '"Buy" read 50, then "Daily reward" wrote 150.', '"Buy" wrote 20 without seeing it.']],
      prompt: ['Value on screen: 20 (page /user, next to "Coins")', `Source: users.coins, _id = ${id} (weak match)`, `Read: GET /api/user, ${me}`, 'History, newest first:',
        ...table(['20', 'POST /api/user/buy', buy, `(had read 50: ${path.basename(readBuy)})`], ['150', 'POST /api/user/daily', daily], ['50', 'outside a request', seed]),
        'Likely cause: lost write. /api/user/buy overwrote the 150 written by /api/user/daily without seeing it.', CONFIRM].join('\n'),
    });
    assert.equal(await askAi(app, 'clicked_value'), untasked(card.prompt));
  },

  async 'a lost write through updateOne: Remove bots writes over what was imported'(t, app) {
    const page = await open(t, app, '/?guild=g2'), id = await app.idOf('guilds', { guildId: 'g2' });
    await shows(page, 'members', '120');
    await pressBoth(page, app, ['Remove bots', 'POST /api/guild/remove-bots'], ['Import members', 'POST /api/guild/import'], 'GET /api/guild');
    await shows(page, 'members', '115');
    const [remove, readRemove, imported, seed, guild] = ['WRITE:remove-bots', 'READ:remove-bots', 'WRITE:import', 'WRITE:seed-guilds', 'READ:guild'].map(app.site);
    assert.deepEqual(words(await ask(page, value(page, 'members'))), {
      title: 'Why 115?',
      lines: [['Source', `guilds collection, _id = ${id}, memberCount field (strong match)`], ['Read', `GET /api/guild, ${guild}`], ['Written', `"Remove bots", ${remove}`], ['Before', `340, "Import members", ${imported}`]],
      notes: [],
      causes: [['Likely cause: lost write', '"Remove bots" read 120, then "Import members" wrote 340.', '"Remove bots" wrote 115 without seeing it.']],
      prompt: ['Value on screen: 115 (page /, next to "Members")', `Source: guilds.memberCount, _id = ${id} (strong match)`, `Read: GET /api/guild, ${guild}`, 'History, newest first:',
        ...table(['115', 'POST /api/guild/remove-bots', remove, `(had read 120: ${path.basename(readRemove)})`], ['340', 'POST /api/guild/import', imported], ['120', 'outside a request', seed]),
        'Likely cause: lost write. /api/guild/remove-bots overwrote the 340 written by /api/guild/import without seeing it.', CONFIRM].join('\n'),
    });
  },

  async 'not saved: the filter of updateOne matches nothing'(t, app) {
    const page = await open(t, app, '/?guild=g3');
    await shows(page, 'language', 'en');
    await press(page, 'Save language', ['POST /api/guild/language', 'GET /api/guild']);
    const why = `Not saved: the write at ${app.site('WRITE:language')} changed 0 documents.`;
    const heard = await askAi(app, 'last_action'), card = await askLast(page);
    assert.equal(heard, untasked(card.prompt).replace(/ \(page [^)]*\)/, ''));
    assert.deepEqual(card, { title: '"Save language", POST /api/guild/language, 200, 0 documents changed', lines: [], notes: [], causes: [[why]],
      prompt: ['Last action: "Save language", POST /api/guild/language, 200 (page /)', why, CONFIRM].join('\n') });
    noCause(await ask(page, value(page, 'language')), 'the language');
  },

  async 'not saved: the model refuses the value and the route says nothing'(t, app) {
    const page = await open(t, app, '/?guild=g4');
    await shows(page, 'prefix', '!');
    await page.getByLabel('New prefix').fill('bot!');
    await press(page, 'Save prefix', ['POST /api/guild/prefix', 'GET /api/guild']);
    const why = 'Not saved: the request returned 200 but its write failed.';
    const error = `Database error: Guild validation failed: settings.prefix: A prefix has at most 3 characters (${app.site('WRITE:prefix')})`;
    const heard = await askAi(app, 'last_action'), card = await askLast(page);
    assert.equal(heard, untasked(card.prompt).replace(/ \(page [^)]*\)/, ''));
    assert.deepEqual(card, { title: '"Save prefix", POST /api/guild/prefix, 200, write failed', lines: [], notes: [], causes: [[why, error]],
      prompt: ['Last action: "Save prefix", POST /api/guild/prefix, 200 (page /)', why, error, CONFIRM].join('\n') });
    noCause(await ask(page, value(page, 'prefix')), 'the prefix');
  },

  async 'not saved: the transaction was aborted'(t, app) {
    const page = await open(t, app, '/user?user=u5'), id = await app.idOf('users', { userId: 'u5' });
    await shows(page, 'coins', '50');
    await press(page, 'Send gift', ['POST /api/user/gift', 'GET /api/user']);
    const why = `Not saved: the request returned 200 and its write was rolled back (${app.site('WRITE:gift')}).`;
    assert.deepEqual(await askLast(page), { title: '"Send gift", POST /api/user/gift, 200, write rolled back', lines: [], notes: [], causes: [[why]],
      prompt: ['Last action: "Send gift", POST /api/user/gift, 200 (page /user)', why, CONFIRM].join('\n') });
    const card = await ask(page, value(page, 'coins'));
    noCause(card, 'the balance');
    assert.deepEqual([card.lines[0], card.lines[2]], [['Source', `users collection, _id = ${id}, coins field (strong match)`], ['Written', `outside a request, ${app.site('WRITE:seed-users')}`]]);
  },

  async 'a stale screen in Svelte: the page does not load again'(t, app) {
    const page = await open(t, app, '/user?user=u6'), id = await app.idOf('users', { userId: 'u6' });
    await shows(page, 'level', '14');
    await press(page, 'Level up', ['POST /api/user/level']);
    const [level, seed, me] = ['WRITE:level', 'WRITE:seed-users', 'READ:user'].map(app.site);
    assert.deepEqual(words(await ask(page, value(page, 'level'))), {
      title: 'Why 14?',
      lines: [['Source', `users collection, _id = ${id}, level field (strong match)`], ['Read', `GET /api/user, ${me}`], ['Written', `outside a request, ${seed}`], ['Then', `value not seen, "Level up", ${level}`]],
      notes: [],
      causes: [['Likely cause: stale screen', 'After the page read this value, the record changed to 15. The screen still shows the old value.']],
      prompt: ['Value on screen: 14 (page /user, next to "Level")', `Source: users.level, _id = ${id} (strong match)`, `Read: GET /api/user, ${me}`, 'History, newest first:',
        ...table(['value not seen', 'POST /api/user/level', level], ['14', 'outside a request', seed]),
        'Likely cause: stale screen. The page read this value with GET /api/user. POST /api/user/level then wrote another value. Current value: 15. The screen still shows the old value.', CONFIRM].join('\n'),
    });
  },

  async 'a stale screen in React: one row of the list'(t, app) {
    const page = await open(t, app, '/shop.html'), id = await app.idOf('items', { name: 'Gold key' }), row = page.getByRole('row', { name: 'Gold key' });
    await press(page, 'Restock', ['POST /api/items/restock'], row);
    const card = await ask(page, row.getByRole('cell').nth(2));
    assert.deepEqual([card.title, card.lines, card.causes], ['Why 3?',
      [['Source', `items collection, _id = ${id}, stock field (strong match)`], ['Read', `GET /api/items, ${app.site('READ:items')}`], ['Written', `outside a request, ${app.site('WRITE:seed-items')}`],
        ['Then', `10, "Restock", ${app.site('WRITE:restock')}`]],
      [['Likely cause: stale screen', 'After the page read this value, the record changed to 10. The screen still shows the old value.']]]);
  },

  async 'an event of the bot puts a setting back'(t, app) {
    const page = await open(t, app, '/?guild=g7'), id = await app.idOf('guilds', { guildId: 'g7' });
    const [prefix, event, guild, seed] = ['WRITE:prefix', 'WRITE:guildUpdate', 'READ:guild', 'WRITE:seed-guilds'].map(app.site);
    await page.getByLabel('New prefix').fill('?');
    await press(page, 'Save prefix', ['POST /api/guild/prefix', 'GET /api/guild']);
    await shows(page, 'prefix', '?');
    const saved = await ask(page, value(page, 'prefix'));
    noCause(saved, 'what was just saved');
    assert.deepEqual(saved.lines.slice(2), [['Written', `"Save prefix", ${prefix}`], ['Before', `!, outside a request, ${seed}`]]);

    await app.event('guildUpdate', { id: 'g7', name: 'Renamed' });
    await until(() => app.db.collection('guilds').findOne({ guildId: 'g7', name: 'Renamed' }), 'the event');
    const stale = await ask(page, value(page, 'prefix'));
    assert.deepEqual([stale.lines.at(-1), stale.causes], [['Then', `!, outside a request, ${event}`],
      [['Likely cause: stale screen', 'After the page read this value, the record changed to !. The screen still shows the old value.']]]);

    await page.reload();
    await shows(page, 'prefix', '!');
    assert.deepEqual(words(await ask(page, value(page, 'prefix'))), {
      title: 'Why !?',
      lines: [['Source', `guilds collection, _id = ${id}, settings.prefix field (strong match)`], ['Read', `GET /api/guild, ${guild}`], ['Written', `outside a request, ${event}`], ['Before', `?, "Save prefix", ${prefix}`]],
      notes: [], causes: [],
      prompt: ['Value on screen: ! (page /, next to "Prefix")', `Source: guilds.settings.prefix, _id = ${id} (strong match)`, `Read: GET /api/guild, ${guild}`, 'History, newest first:',
        ...table(['!', 'outside a request', event], ['?', 'POST /api/guild/prefix', prefix], ['!', 'outside a request', seed]), FIND].join('\n'),
    });
  },

  async 'a member who joins while Remove bots waits is lost'(t, app) {
    const page = await open(t, app, '/?guild=g14'), [remove, joined, seed] = ['WRITE:remove-bots', 'WRITE:guildMemberAdd', 'WRITE:seed-guilds'].map(app.site);
    await shows(page, 'members', '120');
    const answered = answerTo(page, 'POST /api/guild/remove-bots');
    await press(page, 'Remove bots', []);
    await app.afterRead(async () => {
      await app.event('guildMemberAdd', { guildId: 'g14' });
      await until(() => app.db.collection('guilds').findOne({ guildId: 'g14', memberCount: 121 }), 'the member joining');
    });
    await answered;
    await shows(page, 'members', '115');
    const card = await ask(page, value(page, 'members'));
    assert.deepEqual([card.lines.slice(2), card.causes], [[['Written', `"Remove bots", ${remove}`], ['Before', `value not seen, outside a request, ${joined}`]],
      [['Likely cause: lost write', '"Remove bots" read 120, then code outside a request wrote another value.', '"Remove bots" wrote 115 without seeing it.']]]);
    assert.deepEqual(card.prompt.split('\n').slice(3), ['History, newest first:', ...table(['115', 'POST /api/guild/remove-bots', remove, `(had read 120: ${path.basename(app.site('READ:remove-bots'))})`],
      ['value not seen', 'outside a request', joined], ['120', 'outside a request', seed]), 
      'Likely cause: lost write. /api/guild/remove-bots overwrote the value written by code outside a request without seeing it.', CONFIRM]);
  },

  async 'a stale screen: the bot has left the server, and its document is gone'(t, app) {
    const page = await open(t, app, '/?guild=g15');
    await shows(page, 'members', '120');
    await app.event('guildDelete', { id: 'g15' });
    await until(async () => !(await app.db.collection('guilds').findOne({ guildId: 'g15' })), 'the event');
    const card = await ask(page, value(page, 'members')), place = app.site('WRITE:guildDelete');
    // The filter has only the `guildId`. Without a replica set nobody can ask any more which document that was, so the card does not say it for sure.
    const [line, notes] = app.isAlone ? [['Written', `outside a request, ${app.site('WRITE:seed-guilds')}`], [`This document no longer exists. I saw a write to this collection but do not know which document: ${place}`]]
      : [['Then', `deleted, outside a request, ${place}`], []];
    assert.deepEqual([card.lines.at(-1), card.notes, card.causes], [line, notes,
      [['Likely cause: stale screen', 'The record was deleted after the page read this value. The screen still shows the old value.']]]);
  },

  // Which element stood in that place nobody can tell for sure, so the card says no more than that there was a write.
  async 'the wrong element of a list, because another one was removed in the meantime'(t, app) {
    const page = await open(t, app, '/?guild=g12'), rowOf = (user) => page.getByTestId(`warning-${user}`), countOf = (user) => rowOf(user).locator('strong');
    const { warnings } = await app.db.collection('guilds').findOne({ guildId: 'g12' }), appeal = app.site('WRITE:appeal');
    const answered = answerTo(page, 'POST /api/guild/appeal');
    await press(page, 'Appeal', [], rowOf('u2'));
    await app.afterRead(() => press(page, 'Remove', ['POST /api/guild/remove', 'GET /api/guild'], rowOf('u1')));
    await answered;
    await countOf('u3').getByText('1', { exact: true }).waitFor();
    assert.deepEqual((await app.db.collection('guilds').findOne({ guildId: 'g12' })).warnings.map(({ userId, count }) => [userId, count]), [['u2', 41], ['u3', 1]]);
    const spared = await ask(page, countOf('u2')), hit = await ask(page, countOf('u3'));
    noCause(spared, 'the count of u2');
    assert.ok(spared.lines[0][1].includes(`warnings[${warnings[1]._id}].count`) && !spared.lines.some(([, text]) => text.includes(appeal)), spared.prompt);
    assert.ok(hit.lines[0][1].includes(`warnings[${warnings[2]._id}].count`), hit.prompt);
    assert.deepEqual([hit.lines[2], hit.causes], [['Written', 'not seen'], []]);
    assert.ok(hit.prompt.includes(`I saw a write to this document but do not know if it changed this value: ${appeal}`), hit.prompt);
  },

  async 'the driver by itself: a poll stays open, because its id is a number'(t, app) {
    const page = await open(t, app, '/poll?poll=7');
    await shows(page, 'votes', '31');
    await press(page, 'Vote', ['POST /api/poll/vote', 'GET /api/poll']);
    await shows(page, 'votes', '32');
    const card = await ask(page, value(page, 'votes')), place = app.site('WRITE:close');
    noCause(card, 'the vote');
    assert.deepEqual(card.lines, [['Source', 'polls collection, _id = 7, votes field (strong match)'], ['Read', `GET /api/poll, ${app.site('READ:poll')}`],
      ['Written', `"Vote", ${app.site('WRITE:vote')}`], ['Before', `31, outside a request, ${app.site('WRITE:seed-polls')}`]]);
    await press(page, 'Close poll', ['POST /api/poll/close', 'GET /api/poll']);
    const last = await askLast(page);
    assert.deepEqual([last.title, last.causes], ['"Close poll", POST /api/poll/close, 200, 0 documents changed', [[`Not saved: the write at ${place} changed 0 documents.`]]]);
  },
};

const healthy = {
  async '$inc, with the new value in its answer and without'(t, app) {
    const page = await open(t, app, '/user?user=u8'), [daily, tip] = ['WRITE:daily', 'WRITE:tip'].map(app.site);
    await press(page, 'Daily reward', ['POST /api/user/daily', 'GET /api/user']);
    await shows(page, 'coins', '150');
    const rewarded = await ask(page, value(page, 'coins'));
    noCause(rewarded, 'the reward');
    assert.deepEqual(rewarded.lines.slice(2), [['Written', `"Daily reward", ${daily}`], ['Before', `50, outside a request, ${app.site('WRITE:seed-users')}`]]);
    await press(page, 'Tip', ['POST /api/user/tip', 'GET /api/user']);
    await shows(page, 'coins', '155');
    const tipped = await ask(page, value(page, 'coins')), last = await askLast(page);
    noCause(tipped, 'the tip');
    noCause(last, 'the click on Tip');
    assert.deepEqual(tipped.lines.slice(2), [['Written', `"Tip", ${tip}`], ['Before', `150, "Daily reward", ${daily}`]]);
    assert.deepEqual([last.title, last.lines], ['"Tip", POST /api/user/tip, 200, 1 write seen', [['Wrote to', `users collection, ${tip}`]]]);
  },

  async 'an update that changes nothing'(t, app) {
    const page = await open(t, app, '/user?user=u9'), id = await app.idOf('users', { userId: 'u9' });
    await press(page, 'Reset title', ['POST /api/user/title', 'GET /api/user']);
    noCause(await askLast(page), 'the click on Reset title');
    const card = await ask(page, value(page, 'title'));
    noCause(card, 'the title');
    assert.deepEqual([card.lines[0], card.lines[2]], [['Source', `users collection, _id = ${id}, title field (strong match)`], ['Written', `outside a request, ${app.site('WRITE:seed-users')}`]]);
  },

  async 'a setting inside another'(t, app) {
    const page = await open(t, app, '/?guild=g10'), id = await app.idOf('guilds', { guildId: 'g10' });
    await page.getByLabel('New channel').fill('lounge');
    await press(page, 'Save channel', ['POST /api/guild/channel', 'GET /api/guild']);
    await shows(page, 'channel', 'lounge');
    const card = await ask(page, value(page, 'channel'));
    noCause(card, 'the channel');
    noCause(await askLast(page), 'the click on Save channel');
    assert.deepEqual(card.lines, [['Source', `guilds collection, _id = ${id}, settings.modules.welcome.channel field (strong match)`], ['Read', `GET /api/guild, ${app.site('READ:guild')}`],
      ['Written', `"Save channel", ${app.site('WRITE:channel')}`], ['Before', `general, outside a request, ${app.site('WRITE:seed-guilds')}`]]);
  },

  // save() sends the place of the element, `warnings.0.count`, and this one stands in another place once the first is removed.
  async 'an element of a list, changed by its _id, also after another one was removed'(t, app) {
    const page = await open(t, app, '/?guild=g11'), id = await app.idOf('guilds', { guildId: 'g11' }), rowOf = (user) => page.getByTestId(`warning-${user}`);
    const { warnings } = await app.db.collection('guilds').findOne({ guildId: 'g11' }), [warn, forgive, seed] = ['WRITE:warn', 'WRITE:forgive', 'WRITE:seed-guilds'].map(app.site);
    const change = async (user, button, path) => {
      const count = rowOf(user).locator('strong'), old = await count.textContent();
      await press(page, button, [`POST /api/guild/${path}`, 'GET /api/guild'], rowOf(user));
      if (button !== 'Remove') await page.waitForFunction(([name, text]) => document.querySelector(`[data-testid="${name}"] strong`).textContent !== text, [`warning-${user}`, old]);
    };
    const check = async (place, user, text, written, before) => {
      const card = await ask(page, rowOf(user).locator('strong'));
      noCause(card, `the count of ${user}`);
      // Without React the page does not say which row it is, so the match may be weak. The element has to be the right one.
      const [, source] = /^(.*) \((?:strong|weak) match\)$/.exec(card.lines[0][1]) ?? [];
      assert.deepEqual([card.title, source, ...card.lines.slice(2)], [`Why ${text}?`, `guilds collection, _id = ${id}, warnings[${warnings[place]._id}].count field`,
        ['Written', written], ...(before ? [['Before', before]] : [])]);
    };
    const seeded = `outside a request, ${seed}`;
    await change('u2', 'Warn', 'warn');
    await check(1, 'u2', '42', `"Warn", ${warn}`, `41, ${seeded}`);
    await change('u1', 'Forgive', 'forgive');
    await check(0, 'u1', '1', `"Forgive", ${forgive}`, `2, ${seeded}`);
    await change('u1', 'Remove', 'remove');
    await rowOf('u1').waitFor({ state: 'detached' });
    await check(2, 'u3', '41', seeded);
    await change('u3', 'Forgive', 'forgive');
    await check(2, 'u3', '1', `"Forgive", ${forgive}`, `41, ${seeded}`);
    await check(1, 'u2', '42', `"Warn", ${warn}`, `41, ${seeded}`);
  },

  async 'an answer without the _id and with names of its own'(t, app) {
    const page = await open(t, app, '/leveling?guild=g18'), id = await app.idOf('guilds', { guildId: 'g18' });
    await press(page, 'Faster', ['POST /api/leveling', 'GET /api/leveling']);
    await shows(page, 'rate', '25');
    const card = await ask(page, value(page, 'rate')), made = await ask(page, value(page, 'enabled'));
    noCause(card, 'the rate');
    assert.deepEqual(card.lines, [['Source', `guilds collection, _id = ${id}, settings.modules.leveling.rate field (weak match)`], ['Read', `GET /api/leveling, ${app.site('READ:leveling')}`],
      ['Written', `"Faster", ${app.site('WRITE:leveling')}`], ['Before', `15, outside a request, ${app.site('WRITE:seed-guilds')}`]]);
    assert.deepEqual([made.source.kind, made.causes, made.lines], ['computed', [['I did not see the calculation itself', 'Look at the code that makes the value of leveling.leveling.']],
      [['Source', 'may be computed, the code has this text in 1 place, and I cannot tell if that is where it comes from'], ['Shown by', 'web/src/Leveling.svelte:14'], ['In the code', '{leveling.leveling}'], ['Request', `GET /api/leveling, ${app.site('READ:leveling')}`]]]);
  },

  async 'a date'(t, app) {
    const page = await open(t, app, '/?guild=g16'), id = await app.idOf('guilds', { guildId: 'g16' }), [extend, seed] = ['WRITE:extend', 'WRITE:seed-guilds'].map(app.site);
    const source = `guilds collection, _id = ${id}, premiumUntil field (strong match)`, first = await ask(page, value(page, 'premium'));
    noCause(first, 'the date');
    assert.deepEqual([first.lines[0][1], first.lines[2]], [source, ['Written', `outside a request, ${seed}`]]);
    await press(page, 'Extend', ['POST /api/guild/extend', 'GET /api/guild']);
    const card = await ask(page, value(page, 'premium'));
    noCause(card, 'the date after Extend');
    assert.deepEqual([card.lines[0][1], ...card.lines.slice(2)], [source, ['Written', `"Extend", ${extend}`], ['Before', `2027-03-01T12:30:00.000Z, outside a request, ${seed}`]]);
  },

  async 'a document that an event of the bot has made with an upsert, with the defaults of the model'(t, app) {
    await app.event('guildCreate', { id: 'g99', name: 'New server' });
    await until(() => app.db.collection('guilds').findOne({ guildId: 'g99' }), 'the event');
    const page = await open(t, app, '/?guild=g99'), id = await app.idOf('guilds', { guildId: 'g99' });
    // A page without React calls the single digit "Members", so it could also be a count that only the page makes.
    for (const [name, field, match] of [['members', 'memberCount', 'weak'], ['prefix', 'settings.prefix', 'strong']]) {
      const card = await ask(page, value(page, name));
      noCause(card, name);
      assert.deepEqual([card.lines[0][1], ...card.lines.slice(2)], [`guilds collection, _id = ${id}, ${field} field (${match} match)`, ['Written', `outside a request, ${app.site('WRITE:guildCreate')}`]]);
    }
  },

  async 'a write from a command of its own, which ends when it is done'(t, app) {
    const page = await open(t, app, '/user?user=u17');
    await shows(page, 'coins', '50');
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'npm', 'run', 'bonus', 'u17'], { cwd: app.folder, env: app.env, timeout: allowed(30_000) });
    assert.ok(stdout.includes('Player 17 has 60 coins'), stdout + stderr);
    await page.reload();
    await shows(page, 'coins', '60');
    const card = await ask(page, value(page, 'coins'));
    noCause(card, 'the bonus');
    assert.deepEqual(card.lines.slice(2), [['Written', `outside a request, ${app.site('WRITE:bonus')}`], ['Before', `50, outside a request, ${app.site('WRITE:seed-users')}`]]);
  },

  async 'a sum from aggregate, which is computed'(t, app) {
    const page = await open(t, app, '/items'), card = await ask(page, value(page, 'worth'));
    assert.deepEqual([card.source.kind, card.causes, card.lines], ['computed', [['I did not see the calculation itself', 'Look at the code that makes the value of worth.']],
      [['Source', 'may be computed, this value is not in the code'], ['Shown by', 'web/src/Items.svelte:12'], ['In the code', '{worth}'], ['Request', `GET /api/items/worth, ${app.site('READ:worth')}`]]]);
  },

  async 'a value that the server keeps in memory'(t, app) {
    const page = await open(t, app, '/stats?guild=g13'), id = await app.idOf('guilds', { guildId: 'g13' });
    const first = await ask(page, value(page, 'members'));
    noCause(first, 'the first answer');
    assert.deepEqual(first.lines[0], ['Source', `guilds collection, _id = ${id}, memberCount field (strong match)`]);
    await page.reload();
    const again = await ask(page, value(page, 'members'));
    noCause(again, 'the answer from memory');
    assert.deepEqual(again.lines[0], ['Source', `guilds collection, _id = ${id}, memberCount field (weak match, may have come from a cache)`]);
  },

  async 'a list with equal values in several rows, in React and in Svelte'(t, app) {
    const items = await app.db.collection('items').find().sort({ name: 1 }).toArray(), wrong = [];
    assert.ok(items.length >= 12);
    for (const address of ['/shop.html', '/items']) {
      const page = await open(t, app, address);
      for (const { _id, name } of items) for (const [column, field] of [[1, 'price'], [3, 'rarity']]) {
        const { source, causes, lines } = await ask(page, page.getByRole('row', { name }).getByRole('cell').nth(column)), cell = source.read?.cell;
        const right = cell?.key?._id === String(_id) && cell.column === field;
        // Without React nothing on the page says which row it is. Then the tool may ask, but not guess.
        if (causes.length || (source.kind === 'strong' ? !right : address === '/shop.html')) wrong.push(`${address}, ${field} of ${name}: ${lines[0][1]}`);
      }
    }
    assert.deepEqual(wrong, []);
  },
};

// Most people who install MongoDB on their own computer have it like this: no replica set, so no transactions, and the server does not tell what it held a moment ago.
const { 'not saved: the transaction was aborted': _, ...withoutTransaction } = { ...bugs, ...healthy };

const versions = [
  { set: 'mongoose9', names: ['MongoDB 7.9.0', 'Mongoose 9.13.7'], pages: { ...bugs, ...healthy } },
  { set: 'mongoose8', names: ['MongoDB 6.20.0', 'Mongoose 8.24.15'], pages: bugs },
  { set: 'mongoose9', names: ['MongoDB 7.9.0', 'Mongoose 9.13.7'], isAlone: true, pages: withoutTransaction },
];

describe('a bot with a web panel, started with npm run dev and concurrently', { concurrency: 2, skip: noMongo }, () => {
  for (const { set, names, pages, isAlone = false } of versions) describe(`${names.join(', ')}${isAlone ? ', a server without a replica set and with a password' : ''}`, { concurrency: 1 }, () => {
    let app;
    before(async () => { app = await startPanel(set, { on: isAlone ? alone : mongo }); }, { timeout: allowed(300_000) });
    after(() => app?.stop());

    for (const [name, visit] of Object.entries(pages)) test(name, { timeout: allowed(60_000) }, (t) => visit(t, app));

    test('the terminal says what is watched and what to do next', { timeout: allowed(60_000) }, async (t) => {
      await open(t, app, '/');
      const own = () => app.lines().filter((line) => line.includes('but-why: '));
      await until(() => own().length >= 3, 'the lines of the tool');
      assert.deepEqual(own(), ['but-why: will watch: MongoDB, Mongoose', `but-why: watching: ${names.join(', ')}`, 'but-why: ready: hold Alt on the page and click a value']);
    });

    if (set === 'mongoose9' && !isAlone) test('the app answers and prints the same as without the tool', { timeout: allowed(60_000) }, async (t) => {
      const bare = await startPanel(set, { watched: false });
      t.after(() => bare.stop());
      const printed = ({ lines }) => lines().filter((line) => line.startsWith('[bot] ') && !line.includes('but-why: '));
      assert.deepEqual(await callAll(app), await callAll(bare));
      assert.deepEqual(printed(app), printed(bare));
    });

    test('Ctrl+C ends the bot, the web side and the tool', { timeout: allowed(60_000) }, async () => {
      await pressCtrlC(app.child);
      await until(() => hasEnded(app.child), 'the end of the command');
      await until(async () => !(await Promise.all([app.port, app.web].map(answers))).some(Boolean), 'the end of both servers');
    });
  });
});
