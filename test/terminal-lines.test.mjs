import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Lines } from '../dist/command/lines.js';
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
