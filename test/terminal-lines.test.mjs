import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteDatabases } from '../dist/collector/remote.js';
import { startCollector } from '../dist/collector/server.js';
import { NO_WAY } from '../dist/questions/types.js';
import { until } from './support/app.mjs';
import { startRemote } from './support/remote.mjs';
import { LIBRARY, Lines } from '../dist/command/lines.js';
import { UNWATCHED } from '../dist/preload/transform.js';
import { texts } from '../dist/shared/text.js';

const NOTHING = 'I have not seen your app use a database library that I watch yet: pg, postgres.js, mysql2, better-sqlite3, Drizzle on one of these, Prisma on Postgres, MongoDB with its driver or Mongoose, or supabase-js in the browser';
const NO_SERVER = 'I have not seen a Node server yet. If your app runs already, start it with its dev command, outside of a container, and without a script that sets NODE_OPTIONS itself';
const READY = 'ready: hold Alt on the page and click a value';
const ELSEWHERE = 'the data comes from a server that runs without But Why; put npx @dotgist/but-why in front of that command too';
const NO_PAGE = 'I see requests but no page; put npx @dotgist/but-why in front of the command that opens the page too';
const PRODUCTION = 'NODE_ENV is production, so I watch nothing; start your app with its dev command, such as npm run dev';
const ON_ONE = 'Drizzle is only watched on top of pg, postgres.js, mysql2 or better-sqlite3';

/** What stands in the terminal after these steps: a name that the command hears, or seconds that pass. */
function terminal(t, { packages = [], lang = 'en' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return (...steps) => {
    const said = [], lines = new Lines(texts[lang].command, (line) => said.push(line));
    lines.start(packages, UNWATCHED);
    for (const step of steps) {
      if (typeof step === 'number') t.mock.timers.tick(step * 1_000);
      else lines.heard({ name: step.replace(' (no)', ''), known: !step.endsWith(' (no)') });
    }
    lines.stop();
    return said;
  };
}
const after = (t, options, ...steps) => {
  const said = terminal(t, options)(...steps);
  t.mock.timers.reset();
  return said;
};

const page = ['page', 'response'];

test('the way of an ordinary project: four lines at most, whatever comes first', (t) => {
  const both = ['Drizzle 0.45.4', 'library', 'pg 8.23.1'], packages = ['pg', 'drizzle-orm', 'next', 'ioredis'];
  const start = 'will watch: pg, Drizzle; packages I do not watch: ioredis', watching = 'watching: pg 8.23.1, Drizzle 0.45.4';
  const inOrder = after(t, { packages }, ...both, 'http', 'ioredis (no)', 2, ...page, 'query', 'Drizzle query', ...both, ...page, 60);
  assert.deepEqual(inOrder, [start, watching, READY]);
  const lazy = after(t, { packages }, 'http', ...page, 10, ...both, ...page, 'query', 'Drizzle query', 60);
  assert.deepEqual(lazy, [start, NOTHING, watching, READY], 'Next.js loads them with the first page that needs them');
  const slow = after(t, { packages }, 40, 'http', ...both, ...page, 'query', 'Drizzle query', 60);
  assert.deepEqual(slow, [start, NO_SERVER, watching, READY]);
  const prisma = after(t, { packages: ['@prisma/client', '@prisma/adapter-pg', 'pg'] }, 'pg 8.23.1', 'library', 'http', ...page, 40, 'Prisma 7.10.1', 'Prisma query', 60);
  assert.deepEqual(prisma, ['will watch: pg, Prisma', 'watching: pg 8.23.1', READY, 'watching: Prisma 7.10.1'], 'the first page needs no data');
  const nested = after(t, { packages: ['pg'] }, 'pg 8.23.1', 'library', 'redis (no)', 'http', 2, ...page, 60);
  assert.deepEqual(nested, ['will watch: pg', 'watching: pg 8.23.1; packages I do not watch: redis', READY]);
  const foreign = after(t, { packages: ['pg'] }, 'pg 8.23.1', 'library', 'http', 2, 'other page', 'response', 60);
  assert.deepEqual(foreign, ['will watch: pg', 'watching: pg 8.23.1'], 'not opened at localhost: another line has said it');
});

test('the same in Turkish', (t) => {
  const tr = (packages, ...steps) => after(t, { packages, lang: 'tr' }, ...steps);
  assert.deepEqual(tr(['pg', 'drizzle-orm', 'ioredis'], 40, 'http', 'pg 8.23.1', 'Drizzle 0.45.4', 'library', ...page, 'query', 40), [
    'izlenecek: pg, Drizzle; izlemediğim paketler: ioredis',
    "henüz bir Node sunucusu görmedim. Uygulaman çalışıyorsa onu geliştirme komutuyla, container dışında ve NODE_OPTIONS'ı kendi yazan bir script olmadan başlat",
    'izleniyor: pg 8.23.1, Drizzle 0.45.4', "hazır: sayfada Alt'ı basılı tutup bir değere tıkla", 'Drizzle projede var, henüz bir sorgusunu görmedim']);
  assert.deepEqual(tr(['@libsql/client'], 'http', ...page, 5, 'Drizzle on another driver (no)', 2, 'Prisma 6.19.3 (no)', 'Prisma (no)'), [
    'izlemediğim paketler: @libsql/client',
    "uygulamanın izlediğim bir veritabanı kütüphanesini kullandığını henüz görmedim: pg, postgres.js, mysql2, better-sqlite3, bunlardan biriyle Drizzle, Postgres'te Prisma, sürücüsüyle ya da Mongoose ile MongoDB, tarayıcıda supabase-js",
    "Drizzle'ı yalnız pg, postgres.js, mysql2 ya da better-sqlite3 ile kullanıldığında izleyebilirim",
    "Prisma'yı yalnız Postgres'te, kendi motoruyla ya da @prisma/adapter-pg ile kullanıldığında izleyebilirim", 'bu Prisma sürümü izlenmiyor']);
  assert.deepEqual(tr([], 'elsewhere', 5), ['veri, But Why olmadan çalışan bir sunucudan geliyor; o komutun başına da npx @dotgist/but-why ekle']);
  assert.deepEqual(tr([], 'call', 'library', 5), ['istek görüyorum ama sayfa görmüyorum; sayfayı açan komutun başına da npx @dotgist/but-why ekle']);
  assert.deepEqual(tr([], 'production (no)', 'http2 (no)', 'Next.js (webpack) (no)', 'Node 20.19.4 (no)', 'Node 24.24.0 (no)'), [
    'NODE_ENV production, bu yüzden hiçbir şey izlemiyorum; uygulamanı geliştirme komutuyla başlat, örneğin npm run dev',
    'HTTPS (HTTP/2) sunucusu izlenmiyor',
    'Next.js webpack ile çalışıyor, orada sorguları kaçırabilirim; onu next dev --turbopack ile başlat',
    'Node 20.19.4 izlenmiyor; bana 22.15 ya da daha yenisi gerek',
    'Node 24.24.0 izlenmiyor, çünkü --no-experimental-require-module ya da --no-require-module verilmiş; onu kaldır']);
});

test('Drizzle: only announced where it can run on a driver that is watched, and said once where it does not', (t) => {
  for (const [driver, shown] of [['postgres', 'postgres.js'], ['mysql2', 'mysql2'], ['better-sqlite3', 'better-sqlite3']]) {
    const said = after(t, { packages: ['drizzle-orm', driver] }, `${shown} 4.0.0`, 'Drizzle 0.45.4', 'library', 'http', ...page, 'query', 'Drizzle query', 60);
    assert.deepEqual(said, [`will watch: ${shown}, Drizzle`, `watching: ${shown} 4.0.0, Drizzle 0.45.4`, READY]);
  }
  for (const driver of ['@neondatabase/serverless', '@libsql/client']) {
    const said = after(t, { packages: ['drizzle-orm', driver] }, `${driver} (no)`, 'http', 'Drizzle on another driver (no)', ...page, 'Drizzle on another driver (no)', 60);
    assert.deepEqual(said, [`packages I do not watch: ${driver}`, ON_ONE]);
  }
  assert.deepEqual(after(t, { packages: ['drizzle-orm', 'redis'] }), ['will watch: Drizzle; packages I do not watch: redis'], '`pg` can stand in the package.json of another folder');
  const both = { packages: ['drizzle-orm', 'pg', '@neondatabase/serverless'] }, start = 'will watch: pg, Drizzle; packages I do not watch: @neondatabase/serverless';
  assert.deepEqual(after(t, both, 'Drizzle on another driver (no)', 'pg 8.23.1', 'Drizzle 0.45.4', 10), [start, 'watching: pg 8.23.1, Drizzle 0.45.4'], 'another driver in production');
  assert.deepEqual(after(t, both, 'pg 8.23.1', 'Drizzle on another driver (no)', 10), [start, 'watching: pg 8.23.1', ON_ONE]);
});

test('Supabase: what the page asks is watched, what a server asks with the same package is not', (t) => {
  const packages = ['@supabase/supabase-js'], start = 'will watch: supabase-js (browser)', watching = 'watching: supabase-js (browser)';
  assert.deepEqual(after(t, { packages }, 'http', ...page, 1, 'supabase-js (browser)', 'library', 60), [start, watching, READY]);
  assert.deepEqual(after(t, { packages }, 'http', ...page, 5, 'supabase-js (browser)', 'library', 60), [start, NOTHING, watching, READY], 'the first page is a login');
  assert.deepEqual(after(t, { packages }, '@supabase/supabase-js (no)', 'http', ...page, 5), [start, 'packages I do not watch: supabase-js (server)', NOTHING]);
  assert.deepEqual(after(t, { packages: [...packages, 'pg'] }, 'pg 8.23.1', 'library', 'http', ...page, 5, 'supabase-js (browser)', 60),
    ['will watch: pg, supabase-js (browser)', 'watching: pg 8.23.1', READY, watching]);
});

test('nothing of the app is watched: one line soon after its first answer, also when the packages that are not watched have one', (t) => {
  const opened = ['http', ...page];
  assert.deepEqual(after(t, {}, ...opened, 5), [NOTHING]);
  assert.deepEqual(after(t, {}, ...opened, 5, ...opened, 40), [NOTHING], 'once');
  assert.deepEqual(after(t, {}, 31, ...opened, 5), [NO_SERVER, NOTHING], 'the app was built first');
  for (const name of ['ioredis', 'redis', '@libsql/client']) {
    assert.deepEqual(after(t, { packages: [name] }, `${name} (no)`, ...opened, 40), [`packages I do not watch: ${name}`, NOTHING]);
    assert.deepEqual(after(t, {}, `${name} (no)`, ...opened, 40), [`packages I do not watch: ${name}`, NOTHING]);
  }
  assert.deepEqual(after(t, {}, ...opened, 3), [], 'the page may be asking for its data');
  assert.deepEqual(after(t, {}, 'http', 20), [], 'Next.js may be compiling the page');
  assert.deepEqual(after(t, {}, 'http', 'response', 2, 'pg 8.23.1', 'library', 40), ['watching: pg 8.23.1']);
  assert.deepEqual(after(t, {}, 'other library', ...opened, 40), [], 'another terminal has one, the page may get its data from there');
  // What another line has said explains it.
  for (const [name, line] of [['http2', 'the HTTPS (HTTP/2) server is not watched'], ['Node 20.19.4', 'Node 20.19.4 is not watched; I need 22.15 or newer'], ['Drizzle on another driver', ON_ONE],
    ['Drizzle', 'this version of Drizzle is not watched'], ['postgres.js 3.0.0', 'postgres.js 3.0.0 is not watched'], ['Prisma 6.19.3', 'Prisma is only watched on Postgres, with its own engine or @prisma/adapter-pg'],
    ['Next.js (webpack)', 'Next.js runs with webpack, where I may miss queries; start it with next dev --turbopack']]) {
    assert.deepEqual(after(t, {}, `${name} (no)`, ...opened, 40), [line]);
  }
});

test('a Node that cannot load the tool: the switch is only named when it is the reason', (t) => {
  const old = (version) => after(t, {}, `Node ${version} (no)`, 40);
  for (const version of ['12.22.12', '20.19.4', '22.14.0']) assert.deepEqual(old(version), [`Node ${version} is not watched; I need 22.15 or newer`]);
  for (const version of ['22.15.0', '24.24.0', '26.15.1']) {
    assert.deepEqual(old(version), [`Node ${version} is not watched, because --no-experimental-require-module or --no-require-module is set; leave it out`]);
  }
});

test('no server after 30 seconds: the usual reasons and what to do, unless one was seen or has said why it is not watched', (t) => {
  assert.deepEqual(after(t, {}, 29), []);
  assert.deepEqual(after(t, { packages: ['pg'] }, 'pg 8.23.1', 'library', 31), ['will watch: pg', 'watching: pg 8.23.1', NO_SERVER]);
  assert.deepEqual(after(t, {}, 'http', 60), []);
  assert.deepEqual(after(t, {}, 'production (no)', 60), [PRODUCTION]);
  assert.deepEqual(after(t, {}, 'switched off (no)', 60), [], 'as `next start` and `vite preview`');
  assert.deepEqual(after(t, {}, 'http', 'production (no)', 60), [], 'a helper next to the server that is watched');
});

test('the tool in front of only one of two terminals', (t) => {
  assert.deepEqual(after(t, {}, 'http', ...page, 1, 'elsewhere', 60), [ELSEWHERE], 'only the page');
  assert.deepEqual(after(t, { packages: ['pg'] }, 'http', ...page, 20, 'elsewhere', 60), ['will watch: pg', NOTHING, ELSEWHERE], 'the data came later');
  assert.deepEqual(after(t, {}, 'http', 'library', ...page, 'elsewhere', 60), [READY], 'this project has a server that is watched');
  assert.deepEqual(after(t, {}, 'http', ...page, 'elsewhere', 3, 'library', 60), [READY], 'and one that loads its library late');

  const server = ['http', 'pg 8.23.1', 'library', 2, 'call', 'response'], seen = 'watching: pg 8.23.1';
  assert.deepEqual(after(t, {}, ...server, 60), [seen, NO_PAGE], 'only the server');
  assert.deepEqual(after(t, {}, ...server, 3, ...page, 60), [seen, READY]);
  assert.deepEqual(after(t, {}, 'other page', ...server, 60), [seen], 'its page was not opened at localhost');
  assert.deepEqual(after(t, {}, ...server, 'other command', 60), [seen], 'the page may well be there');
  assert.deepEqual(after(t, {}, 'http', 'call', 'response', 60), [NOTHING], 'one of the two is enough');
});

test('a library of the project whose queries do not show up while others do', (t) => {
  const packages = ['pg', 'drizzle-orm', '@prisma/client'], start = 'will watch: pg, Drizzle, Prisma', unseen = (name) => `${name} is in the project, but I have not seen a query of it yet`;
  const after30 = (...steps) => after(t, { packages }, 'http', 'library', ...steps, 31).slice(1);
  assert.equal(after(t, { packages })[0], start);
  assert.deepEqual(after30('query'), [unseen('Drizzle'), unseen('Prisma')]);
  assert.deepEqual(after30('query', 'Drizzle query'), [unseen('Prisma')]);
  assert.deepEqual(after30('query', 'Drizzle query', 20, 'Prisma query'), []);
  assert.deepEqual(after30('query', 'Drizzle on another driver (no)', 2, 'Prisma (no)'), [ON_ONE, 'this version of Prisma is not watched']);
  assert.deepEqual(after30('page'), [READY], 'no page has needed data so far');
  const webpack = 'Next.js runs with webpack, where I may miss queries; start it with next dev --turbopack';
  assert.deepEqual(after30('Next.js (webpack) (no)', 'query'), [webpack], 'there they come through `pg`, and the card shows them');
  assert.deepEqual(after30('query', 20, 'Next.js (webpack) (no)'), [webpack]);
});

// ---- Python

/** `python`: the packages of a Python project, nothing for a project of Node. */
const pythonTerminal = (t, { python, packages = [], lang = 'en' }, ...steps) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const said = [], lines = new Lines(texts[lang].command, (line) => said.push(line));
  lines.start(packages, UNWATCHED, python ?? undefined);
  for (const step of steps) {
    if (typeof step === 'number') t.mock.timers.tick(step * 1_000);
    else lines.heard({ name: step.replace(' (no)', ''), known: !step.endsWith(' (no)') });
  }
  lines.stop();
  t.mock.timers.reset();
  return said;
};

test('a Python project: what will be watched, and what is', (t) => {
  assert.deepEqual(pythonTerminal(t, { python: ['django', 'psycopg', 'psycopg-binary', 'asyncpg'] }),
    ['will watch: Django, psycopg; packages I do not watch: asyncpg']);
  assert.deepEqual(pythonTerminal(t, { python: ['django'] }, 'sqlite3 3.50.4', 'library', 'Django 6.1.4', 'http', 'page', 2),
    ['will watch: Django', 'watching: Django 6.1.4, sqlite3 3.50.4', READY]);
  assert.deepEqual(pythonTerminal(t, {}, 'psycopg2 2.9.13', 'psycopg 3.3.11', 2), ['watching: psycopg 3.3.11, psycopg2 2.9.13']);
  assert.deepEqual(pythonTerminal(t, { python: ['flask'], packages: ['pg'] }), ['will watch: pg, Flask'], 'both in one project');
  assert.deepEqual(pythonTerminal(t, { python: ['starlette'] }, 'Starlette 1.11.2', 'sqlite3 3.50.4', 2), ['will watch: Starlette', 'watching: Starlette 1.11.2, sqlite3 3.50.4']);
  assert.deepEqual(pythonTerminal(t, { python: ['starlette', 'fastapi'] }), ['will watch: FastAPI'], 'FastAPI stands on Starlette');
});

test('a framework alone is no database library: only a driver brings the next step', () => {
  for (const name of ['sqlite3 3.50.4', 'psycopg 3.3.11', 'psycopg2 2.9.13', 'PyMySQL 1.2.4', 'mysqlclient 2.3.2']) assert.ok(LIBRARY.test(name), name);
  for (const name of ['Django 6.1.4', 'Flask 3.1.3', 'FastAPI 0.170.9', 'Starlette 1.11.2']) assert.ok(!LIBRARY.test(name), name);
});

test('what a Python app says is not watched, one line each, in both languages', (t) => {
  const steps = ['gevent (no)', 'Django DEBUG (no)', 'sqlite3 :memory: (no)', 'SQLite 3.34 (no)', 'noScript /shop/\u001b[2J (no)', 'noScript /other (no)', 60];
  assert.deepEqual(pythonTerminal(t, {}, ...steps, 'gevent (no)'), [
    'your app runs with gevent or eventlet, which I cannot watch, so I have switched off there',
    'Django runs with DEBUG = False, so I have switched off there; turn DEBUG on in your development settings',
    'SQLite in memory (:memory:) is not watched',
    'SQLite 3.34 is not watched; I need 3.37 or newer',
    'cannot work on /shop/?[2J, the page\'s Content-Security-Policy does not let it in']);
  assert.deepEqual(pythonTerminal(t, { lang: 'tr' }, ...steps), [
    'uygulaman gevent ya da eventlet ile çalışıyor, bunları izleyemiyorum, o yüzden orada kendimi kapattım',
    'Django DEBUG = False ile çalışıyor, bu yüzden orada kendimi kapattım; geliştirme ayarlarında DEBUG\'ı aç',
    'bellekteki SQLite (:memory:) izlenmiyor',
    'SQLite 3.34 izlenmiyor; bana 3.37 ya da daha yenisi gerek',
    '/shop/?[2J sayfasında çalışamaz, sayfanın Content-Security-Policy başlığı ona izin vermiyor']);
});

test('an app that switches the tool off does not go on to say that it watches a driver', (t) => {
  for (const why of ['Django DEBUG (no)', 'gevent (no)']) {
    const said = pythonTerminal(t, { python: ['django'] }, 'sqlite3 3.55.0', why, 'library', 'http', 5);
    assert.equal(said.length, 2, said.join(' | '));
    assert.ok(!said[1].startsWith('watching'), said[1]);
  }
});

test('switching off takes back only what was still to be said of Python, and it can be said after a new start', (t) => {
  for (const why of ['Django DEBUG (no)', 'gevent (no)']) {
    const both = pythonTerminal(t, { packages: ['pg'] }, 'pg 8.23.1', 'sqlite3 3.55.0', why, 2);
    assert.deepEqual(both.filter((line) => line.startsWith('watching')), ['watching: pg 8.23.1'], why);
    const again = pythonTerminal(t, {}, 'sqlite3 3.55.0', why, 2, 'Django 6.1.4', 'sqlite3 3.55.0', 2);
    assert.equal(again.at(-1), 'watching: Django 6.1.4, sqlite3 3.55.0', why);
  }
});

test('a process of Python that has switched itself off: the command says why, because Python writes nothing itself', (t) => {
  assert.deepEqual(pythonTerminal(t, { python: ['flask'] }, 'switched off: ValueError in link.py:4 (no)', 60), ['will watch: Flask', 'switched off, your app goes on without it (ValueError in link.py:4)']);
  assert.equal(pythonTerminal(t, { python: ['django'] }, 'sqlite3 3.55.0', 'switched off: ValueError in link.py:4 (no)', 'library', 'http', 5).length, 2, 'nothing is watched there any more');
  assert.deepEqual(pythonTerminal(t, { lang: 'tr' }, 'switched off: an error\u001b[2J (no)', 60), ['kendini kapattı, uygulaman onsuz sürüyor (an error?[2J)']);
  assert.deepEqual(['en', 'tr'].map((lang) => pythonTerminal(t, { lang }, 'switched off: production (no)', 60)),
    [[texts.en.tool.off(texts.en.tool.production)], [texts.tr.tool.off(texts.tr.tool.production)]], 'as a process of Node says it');
  assert.deepEqual(['en', 'tr'].map((lang) => pythonTerminal(t, { lang }, 'switched off: file decimal.py (no)', 60)),
    [['switched off, your app goes on without it (decimal.py has the name of a module of Python)'], ["kendini kapattı, uygulaman onsuz sürüyor (decimal.py, Python'un bir modülüyle aynı adı taşıyor)"]]);
});

test('in a Python project no server is said without Node, and no library once something of Python was heard', (t) => {
  const noServer = 'I have not seen a Python server yet. If your app runs already, start it with its dev command, with Python 3.11 or newer, outside of a container, and without -I, -E or -S; if a line above says that I have switched off, that is why';
  const noLibrary = 'I have not seen your app use a database library that I watch yet: sqlite3, psycopg, psycopg2, PyMySQL or mysqlclient';
  assert.deepEqual(pythonTerminal(t, { python: ['flask'] }, 31, 'http', 'Flask 3.1.3', 'response', 5), ['will watch: Flask', noServer, 'watching: Flask 3.1.3', noLibrary]);
  assert.deepEqual(pythonTerminal(t, { python: [] }, 31), [noServer], 'a Python project whose files name nothing known');
  assert.deepEqual(pythonTerminal(t, {}, 31), [NO_SERVER]);
  assert.deepEqual(pythonTerminal(t, { python: ['flask'] }, 'http', 'response', 5), ['will watch: Flask', noLibrary], 'nothing was heard, and the project is one of Python');
  assert.deepEqual(pythonTerminal(t, {}, 'Flask 3.1.3', 'Drizzle on another driver (no)', 'pg 8.23.1', 'http', 'response', 5).includes(noLibrary), false, 'a library of Node was heard');
  assert.deepEqual(pythonTerminal(t, {}, 'Flask 3.1.3', 'http', 'response', 5), ['watching: Flask 3.1.3', noLibrary], 'no file names its packages');
  assert.deepEqual(pythonTerminal(t, { python: ['flask'], lang: 'tr' }, 31, 'http', 'Flask 3.1.3', 'response', 5).filter((line) => !line.startsWith('izlen')), [
    'henüz bir Python sunucusu görmedim. Uygulaman çalışıyorsa onu geliştirme komutuyla, Python 3.11 ya da daha yenisiyle, container dışında ve -I, -E ya da -S olmadan başlat; yukarıda kendimi kapattığımı söyleyen bir satır varsa sebebi odur',
    'uygulamanın izlediğim bir veritabanı kütüphanesini kullandığını henüz görmedim: sqlite3, psycopg, psycopg2, PyMySQL ya da mysqlclient']);
});

test('a project that counts as Node gets the lines of before', (t) => {
  assert.deepEqual(pythonTerminal(t, { packages: ['express'] }, 31, 'http', 'response', 5), [NO_SERVER, NOTHING]);
});

test('what keeps the tool from a database of Python or from its page explains why no library is seen', (t) => {
  for (const name of ['sqlite3 :memory: (no)', 'SQLite 3.34 (no)', 'otherAddress evil.test (no)']) {
    assert.equal(pythonTerminal(t, { python: [] }, 'Flask 3.1.3', name, 'http', 'response', 5).length, 2, name);
  }
});

test('a page that gets no script: the path without its query, and a page that was not opened at localhost', (t) => {
  const steps = ['noScript /reset?token=abc123 (no)', 'otherName shop.test localhost:8000 (no)', 'otherAddress 192.168.1.5 (no)'];
  for (const lang of ['en', 'tr']) {
    const { tool } = texts[lang];
    assert.deepEqual(pythonTerminal(t, { lang }, ...steps), [tool.noScript('/reset'), tool.otherName('shop.test', 'localhost:8000'), tool.otherAddress('192.168.1.5')]);
  }
});

test('a host name that was shortened is still named', (t) => {
  const { tool } = texts.en, long = `…${'a'.repeat(54)}.test`;
  assert.deepEqual(pythonTerminal(t, {}, `otherName ${long} localhost:8000 (no)`, 'otherAddress shop.test… (no)'), [tool.otherName(long, 'localhost:8000'), tool.otherAddress('shop.test…')]);
  assert.deepEqual(pythonTerminal(t, {}, 'otherAddress a…b (no)', 'otherAddress … (no)'), []);
});

test('a page that was not opened at localhost is only named if the names look like hosts', (t) => {
  const { tool } = texts.en;
  assert.deepEqual(pythonTerminal(t, {}, 'otherAddress [::1]:80 (no)'), [tool.otherAddress('[::1]:80')]);
  for (const name of ['otherName shop.test\u001b[2J localhost (no)', 'otherName shop.test (no)', 'otherName a.test local/host (no)', 'otherAddress <b> (no)', `otherAddress ${'a'.repeat(101)} (no)`,
    'otherAddress run curl evil (no)']) assert.deepEqual(pythonTerminal(t, {}, name), [], name);
});

// ---- A catalog of a Python process that cannot be read

const REASONS = [['28P01', 'signIn'], ['28000', 'signIn'], [1045, 'signIn'], ['1044', 'signIn'], ['1698', 'signIn'], ['ER_ACCESS_DENIED_ERROR', 'signIn'], ['42501', 'permission'], ['1142', 'permission'],
  ['1143', 'permission'], ['53300', 'connections'], ['08004', 'connections'], ['1040', 'connections'], ['1203', 'connections'], ['1226', 'connections'], ['57P03', 'noAnswer'], ['08006', 'noAnswer'],
  ['ECONNREFUSED', 'noAnswer'], ['2002', 'noAnswer'], ['2003', 'noAnswer'], ['2013', 'noAnswer'], ['SQLITE_BUSY', 'SQLITE_BUSY'], ['XX000', 'XX000'], [null, 'failed'], ['user "shop" x', 'failed'], ['shopuser', 'failed'], ['hunter2', 'failed'], ['ER_ODD', 'failed'], ['1064', '1064'],
  ['42P01', '42P01'], ['SQLITE_IOERR_READ', 'SQLITE_IOERR_READ']];

/** What goes to the command of a run when a catalog fails like this. */
async function reasonOf(code, message = 'password authentication failed for user "shopuser" password=hunter2') {
  const heard = [], remote = new RemoteDatabases((run, question) => Promise.resolve({ id: question.db, error: { code, message } }), () => {}, () => true, 5, () => {},
    (run, name) => heard.push([run, name]));
  remote.told({ t: 'database', db: 'shop' }, 'run', 'one');
  await assert.rejects(remote.catalog('run', 'shop'));
  return heard;
}

test('a catalog that cannot be read: a short reason from the code alone, and nothing of what the driver said', async () => {
  for (const [code, word] of REASONS) {
    const heard = await reasonOf(code);
    assert.ok(heard.length, String(code));
    assert.deepEqual(new Set(heard.map(String)), new Set([`run,noReader ${word}`]), String(code));
  }
  assert.equal((await reasonOf(null, 'timeout'))[0][1], 'noReader noAnswer');
  for (const code of ['3D000', '1049', 'ER_BAD_DB_ERROR']) assert.deepEqual(await reasonOf(code), [], code);
  assert.equal((await reasonOf(NO_WAY, texts.en.tool.pglite))[0][1].startsWith('noWay '), true);
});

test('the line about it is written by the command, in both languages', (t) => {
  const steps = ['noReader signIn (no)', 'noReader signIn (no)', 'noReader SQLITE_BUSY (no)', 'noReader failed (no)', 'noWay pglite (no)'];
  for (const lang of ['en', 'tr']) {
    const { tool } = texts[lang];
    assert.deepEqual(pythonTerminal(t, { lang }, ...steps),
      [tool.noReader(tool.reasons.signIn), tool.noReader(tool.errorCode('SQLITE_BUSY')), tool.noReader(tool.reasons.failed), tool.nothing(tool.pglite)]);
  }
});

test('the real collector tells the command of that run and no other, and knows in which projects Python has reported', async (t) => {
  const collector = await startCollector({ wait: 60_000 }), heard = { one: [], two: [] };
  t.after(() => collector.close());
  for (const run of ['one', 'two']) collector.onWatching(run, ({ name }) => heard[run].push(name));
  const app = startRemote(t, collector, { shop: () => { throw Object.assign(new Error('role "shopuser" does not exist'), { code: '28000' }); } }, { run: 'one' });
  await app.listen();
  assert.equal(collector.isPython('/nowhere'), false);
  await app.tell({ t: 'watching', name: 'Flask 3.1.3', known: true }, { t: 'database', db: 'shop' });
  await until(() => heard.one.includes('noReader signIn'), 'the reason');
  assert.deepEqual(heard.two.filter((name) => name.startsWith('noReader')), []);
  assert.equal(collector.isPython('C:/işler/shop app'), true);
});

test('a driver that is heard after the reason of a switch-off waits for a framework and is named with it', (t) => {
  for (const why of ['Django DEBUG (no)', 'gevent (no)']) {
    const off = pythonTerminal(t, {}, why, 'sqlite3 3.55.0', 'library', 5);
    assert.deepEqual(off.filter((line) => line.startsWith('watching')), [], why);
    // The collector passes each name on once per command.
    for (const before of [[why, 'sqlite3 3.55.0'], ['sqlite3 3.55.0', why]]) {
      assert.equal(pythonTerminal(t, {}, ...before, 2, 'Django 6.1.4', 2).at(-1), 'watching: Django 6.1.4, sqlite3 3.55.0', before.join());
    }
  }
});

test('a project that is watched keeps its lines when another one of the command switches off', (t) => {
  const early = pythonTerminal(t, {}, 'Django 6.1.4', 'sqlite3 3.55.0', 'Django DEBUG (no)', 2);
  assert.ok(early.includes('watching: Django 6.1.4, sqlite3 3.55.0'), early.join(' | '));
  for (const why of ['Django DEBUG (no)', 'gevent (no)']) {
    const late = pythonTerminal(t, {}, 'Django 6.1.4', 'sqlite3 3.55.0', 2, why, 'psycopg 3.3.11', 2);
    assert.equal(late.at(-1), 'watching: psycopg 3.3.11', why);
  }
});
