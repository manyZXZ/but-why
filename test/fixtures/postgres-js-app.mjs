// A server with one path for each thing that `postgres-js.test.mjs` looks at. "// <name>" marks the line of a query.
// It needs these empty tables: notes (id int primary key, name text), copied (id int, name text), people (person_id int primary key, coin_balance int, nick_name text).
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import postgres, { isOld } from './postgres-js.mjs';

const url = process.env.DATABASE_URL;
const options = { max: 2, onnotice() {} };
const sql = postgres(url, options);
const single = postgres(url, { ...options, max: 1 });
const camel = postgres(url, { ...options, transform: postgres.camel });
const file = path.resolve('test/fixtures/postgres-js-query.sql');
const PATH = "select current_setting('search_path') as path";

// Clients whose one connection is opened by the first request. What it hears later belongs to nobody.
const told = [];
const opened = Object.fromEntries(['query', 'begin', 'reserve'].map((by) => [by, postgres(url, { ...options, max: 1, onnotify: (channel) => {
  told.push(sql.unsafe(`select '${channel}' as told`).execute()); // told
} })]));

const everyone = () => sql`select id from notes`; // created
const shared = Array.from({ length: 20 }, (_, n) => sql`select ${`u${n}`}::text as shared`); // shared

const jobs = [];
let wake;
(async () => {
  for (;;) {
    if (!jobs.length) await new Promise((resolve) => { wake = resolve; });
    for (const { query, done } of jobs.splice(0)) done(await query);
  }
})();

/** For what version 3 does not recover from. */
const alone = async (work) => {
  const own = postgres(url, options);
  try {
    return await work(own);
  } finally {
    await own.end({ timeout: 1 });
  }
};
const inTransaction = (work) => sql.begin(work);
const mine = (error) => {
  if (error.message !== 'taken back') throw error;
};

const routes = {
  secrets: async () => {
    await sql`insert into safes ${sql({ id: 2, recovery_codes: ['WRIT-1111'], backup_codes: sql.json(['WRIT-2222']), tags: ['sent'] })}`;
    return (await camel`select * from safes order by id`)[0];
  },
  // ---- One query, with the id of the request in it
  tagged: async (id) => (await sql`select ${id}::text as id`)[0].id, // tagged
  unsafe: async (id) => (await sql.unsafe('select $1::text as id', [id]))[0].id, // unsafe
  executed: async (id) => {
    const query = sql`select ${id}::text as id`; // executed
    query.execute();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    return (await query)[0].id;
  },
  returned: (id) => sql`select ${id}::text as id`.then(([row]) => row.id), // returned
  values: async (id) => (await sql`select ${id}::text as id`.values())[0][0], // values
  prepared: async (id) => (await sql.unsafe('select $1::text as id', [id], { prepare: true }))[0].id, // prepared
  cursor: async (id) => {
    const ids = [];
    for await (const rows of sql`select ${id}::text as id, n from generate_series(1, 5) n`.cursor(2)) { // cursor
      for (const row of rows) {
        ids.push(row.id);
        row.id = 'changed by the app';
        await sql`select ${id}::text as inside`; // inside a cursor
      }
    }
    return ids.length === 5 ? ids[4] : ids;
  },
  parts: async (id) => {
    let last;
    for await (const rows of sql`select ${id}::text as id, n from generate_series(1, 5) n`.cursor(2)) last = rows.at(-1).id; // parts
    return last;
  },
  stepped: async (id) => {
    const seen = [];
    await sql`select ${id}::text as id, n from generate_series(1, 5) n`.cursor(2, async (rows) => { // stepped
      seen.push(...rows.map((row) => row.id));
      await sql`select ${id}::text as inside`; // inside a step
    });
    return seen[4];
  },
  each: async (id) => {
    const inside = [];
    await sql`select ${id}::text as id, n from generate_series(1, 3) n`.forEach((row) => { // each
      inside.push(sql`select ${row.id}::text as inside`.execute()); // inside each
      row.id = 'changed by the app';
    });
    return (await Promise.all(inside))[2][0].inside;
  },
  shared: async (id) => (await shared[Number(id.slice(1))])[0].shared,
  later: (id) => {
    const query = sql`select ${id}::text as id`; // later
    return new Promise((done) => {
      jobs.push({ query, done: ([row]) => done(row.id) });
      wake();
    });
  },
  inBegin: (id) => sql.begin(async (tx) => (await tx`select ${id}::text as id`)[0].id), // in begin
  reserved: async (id) => {
    const own = await sql.reserve();
    try {
      return (await own`select ${id}::text as id`)[0].id; // reserved
    } finally {
      own.release();
    }
  },

  // ---- What a query is
  file: async (id) => (await sql.file(file, [Number(id), 'from a file']))[0].name, // file
  'no-file': () => sql.file('nowhere.sql'),
  fragments: async (id) => {
    const which = sql`person_id = ${Number(id)}`, fields = ['person_id', 'coin_balance'];
    const [row] = await sql`update ${sql('people')} set ${sql({ coin_balance: 7, nick_name: 'n' })} where ${which} ${sql``} returning ${sql(fields)}`; // fragments
    return row;
  },
  created: async () => {
    const query = everyone();
    void sql`select 1 as never`;
    return (await query).length;
  },
  described: () => sql`select id from notes`.describe(),
  raw: async () => (await sql`select 1 as n, 'a' as text`.raw())[0].map(String),
  several: async () => (await sql`begin; insert into notes values (4, 'a;b') on conflict do nothing; commit; select 1 as a; select 2 as b, 3 as c`.simple()).length,
  mixed: async (empty) => {
    const rows = [];
    await single.unsafe(`select person_id as coin_balance from people where person_id = 1; select coin_balance from people where person_id = ${empty ? 0 : 1}`).forEach((row) => rows.push(row));
    return rows;
  },
  'several-writes': async () => sql.unsafe("insert into notes values (5, 'five') on conflict do nothing; delete from notes where id > 100; select 6 as six"),
  copy: async () => {
    // Version 3 hangs when this fails.
    await pipeline(['70\tseventy\n'], await sql`copy copied from stdin`.writable());
    const lines = [];
    await pipeline(await sql`copy (select 1 as n) to stdout`.readable(), new Writable({ write(part, _, done) {
      lines.push(String(part));
      done();
    } }));
    return lines.join('');
  },
  left: async () => {
    for await (const [row] of sql`select n from generate_series(1, 5) n`.cursor(1)) return row.n;
  },
  'many-parts': async () => {
    let count = 0;
    for await (const rows of sql`select n from generate_series(1, 1000) n`.cursor(90)) count += rows.length;
    await sql`select n as each from generate_series(1, 1000) n`.forEach(() => { count++; });
    return count;
  },
  'older-cursor': async () => {
    const query = sql`select 1 as n`.cursor(1, () => {});
    // A cursor iterator in 4.0 installs its own resolve and reject instead of fulfil and fail.
    query.resolve = query.fulfil;
    query.reject = query.fail;
    await query;
  },
  batch: async () => (await sql.batch([
    sql`insert into notes values (20, 'twenty') on conflict (id) do update set name = 'twenty' returning id`, // first of the batch
    sql`select ${'b'}::text as second`, // second of the batch
  ])).map((rows) => rows.length),
  'broken-batch': () => sql.batch([
    sql`insert into notes values (21, 'twenty-one')`, // good one
    sql`insert into notes values (21, 'again')`, // bad one
  ]).catch(({ code }) => code),

  // ---- Values
  many: async () => (await sql`select n from generate_series(1, 10000) n`).length,
  long: async () => (await sql`select 1 as id, repeat('x', 5000) as text, repeat('y', 2000) as short`)[0].text.length,
  types: async () => (await sql`select 1::int2 as small, 2.50::numeric as amount, 9007199254740993::int8 as big, true as yes, null::int as nothing, 'NaN'::float8 as nan,
    '2026-12-27 09:00:00+00'::timestamptz as moment, '{"a":1}'::jsonb as json, array[1,2] as list, '\\x01'::bytea as bytes, interval '1 day' as span`).count,
  params: async () => (await sql`select ${new Date(Date.UTC(2026, 11, 27, 9))}::timestamptz as a, ${String(2n ** 60n)}::int8 as b, ${sql.json({ a: 1 })}::jsonb as c, ${[1, 2]}::int[] as d,
    ${Buffer.from('a')}::bytea as e, ${null}::text as f, ${2.5}::numeric as g, ${'x'.repeat(2_001)}::text as h, ${true}::bool as i, ${sql.json('text')}::jsonb as j`).count,
  // The text that is sent is not always the value.
  'own-types': async () => {
    const own = postgres(url, { ...options, max: 1, types: { money: { to: 1700, from: [1700], serialize: (cents) => (cents / 100).toFixed(2), parse: (text) => Math.round(Number(text) * 100) } } });
    const [row] = await own`select ${1234}::numeric as price, ${'2026-12-27 09:00'}::timestamptz as moment, ${'2026-12-27 09:00'}::timestamptz::text as held`;
    await own.end();
    return row;
  },
  transformed: async () => {
    await sql`insert into people values (9, 90, 'nine') on conflict (person_id) do update set coin_balance = 90`;
    const [row] = await camel`select person_id, coin_balance, 1 as one_more from people where person_id = ${9}`;
    const [[first]] = await camel`select person_id from people where person_id = ${9}`.values();
    return { ...row, first };
  },
  'changed-rows': async () => {
    const own = postgres(url, { ...options, max: 1, transform: { row: (row) => (row.n === 1 ? { twice: row.n * 2, kept: row.kept } : 'no row') } });
    const rows = await own`select n, n * 10 as kept from generate_series(1, 2) n`;
    await own.end();
    return [...rows];
  },
  'failing-row': async () => {
    const own = postgres(url, { ...options, max: 1, transform: { row: () => ({ get n() { throw new Error('not for you'); }, fine: 'fine' }) } });
    const [row] = await own`select 1 as n`;
    await own.end();
    return row.fine;
  },
  'same-names': async () => [...await sql`select 1 as id, 'a' as name, 2 as id`],
  'same-names-in-order': async () => [...await sql`select 1 as id, 'a' as name, 2 as id`.values()],

  // ---- Errors
  fails: () => sql`select nope`,
  duplicate: async () => {
    await sql`insert into notes values (30, 'thirty') on conflict do nothing`;
    return sql`insert into notes values (${30}, ${'again'})`;
  },
  undefined: (id) => sql`update notes set name = ${undefined} where id = ${id}`,
  'undefined-inside': () => sql`update notes set ${sql({ name: undefined })}`,
  nowhere: () => postgres(url.replace(/:\d+\//, ':1/'), { ...options, max: 1 })`select ${1}::int as unheard`,
  'thrown-in-a-step': () => alone((own) => own`update notes set name = name returning id`.cursor(1, () => { throw new Error('of the app'); }).catch(({ message }) => message)),

  // ---- Transactions
  commit: () => inTransaction((tx) => tx`insert into notes values (1, 'one') on conflict do nothing`).then(({ count }) => count),
  rollback: () => inTransaction(async (tx) => {
    await tx`insert into notes values (2, 'two')`;
    throw new Error('taken back');
  }).catch(mine),
  // A query that fails takes the transaction back, also when the app goes on.
  'failed-commit': () => inTransaction(async (tx) => {
    await tx`select nope`.catch(() => {});
    return 'goes on';
  }).catch(({ code }) => code),
  savepoints: () => inTransaction(async (tx) => {
    await tx`insert into notes values (40, 'kept') on conflict do nothing`;
    await tx.savepoint(async (inner) => {
      await inner`insert into notes values (41, 'gone')`;
      throw new Error('taken back');
    }).catch(mine);
    return tx.savepoint('My point', (inner) => inner`select 1 as n`);
  }).then(({ length }) => length),
  together: () => inTransaction((tx) => [tx`select 1 as a`, tx`select 2 as b`]).then(({ length }) => length),
  twoPhase: async () => {
    await inTransaction(async (tx) => {
      await tx`insert into notes values (50, 'fifty') on conflict do nothing`;
      await tx.prepare('tx-1');
    });
    await sql`select 1 as between`;
    return (await sql.unsafe("commit prepared 'tx-1'")).command;
  },
  byHand: async () => {
    const own = await sql.reserve();
    await own`start transaction`;
    await own`insert into notes values (60, 'sixty') on conflict do nothing`;
    await sql`select 1 as beside`;
    const { command } = await own`commit`;
    await own`select 1 as after`;
    own.release();
    return command;
  },
  'several-ends': async () => {
    const own = await sql.reserve();
    const run = (text) => own.unsafe(text).catch(() => {});
    for (const text of ['begin', 'select nope', 'commit; select 1 as a', 'begin; select 1 as b; commit', 'begin; select 1 as c; rollback',
      'begin', 'savepoint s', 'select nope', 'rollback to s', 'select 1 as d; commit; select 1 as e']) await run(text);
    own.release();
  },
  // Only a client with one connection may do this.
  single: async () => {
    await single`begin`;
    await single`select 1 as inside`;
    return (await single`rollback`).command;
  },
  refused: () => sql`begin`.catch(({ code }) => code),
  lost: () => alone(async (client) => {
    const own = await client.reserve();
    const [{ pid }] = await own`select pg_backend_pid() as pid`;
    await own`begin`;
    await own`insert into notes values (3, 'three')`;
    // At once, because version 3 ends the whole app when a query comes after its connection has closed, also without the tool.
    await Promise.all([own`select pg_sleep(9) as late`.catch(() => {}), single`select pg_terminate_backend(${pid})`]);
    own.release();
    // In version 3 the next query may never end, or get this error once more.
    return isOld ? 1 : (await client`select 1 as back`)[0].back;
  }),
  atOnce: (id) => Promise.all(Array.from({ length: 10 }, (_, n) => sql.begin(async (tx) => {
    await tx`select ${`${id}-${n}`}::text as one`;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await tx`select ${`${id}-${n}`}::text as two`;
  }))).then(({ length }) => length),
  'search-path': async () => {
    const own = await sql.reserve();
    for (const text of ['select 1', 'set search_path to a', 'reset search_path', 'begin', 'set local search_path to a', 'commit', "select set_config('search_path', 'a', false)", 'reset all']) {
      await own.unsafe(text);
      await own.unsafe(PATH);
    }
    own.release();
    const other = postgres(url, { ...options, max: 1, connection: { search_path: 'a' } });
    await other.unsafe(PATH);
    await other.end();
  },

  // ---- Connections
  open: async (by) => {
    const client = opened[by];
    if (by === 'query') await client`listen heard_by_query`;
    if (by === 'begin') await client.begin((tx) => tx`listen heard_by_begin`);
    if (by === 'reserve') {
      const own = await client.reserve();
      await own`listen heard_by_reserve`;
      own.release();
    }
  },
  tell: async (by) => {
    const { length } = told;
    await sql.notify(`heard_by_${by}`, '');
    while (told.length === length) await new Promise((resolve) => { setTimeout(resolve, 5); });
    return (await told.at(-1))[0].told;
  },
  listen: async () => {
    const heard = [];
    let done;
    const all = new Promise((resolve) => { done = resolve; });
    const { unlisten } = await sql.listen('news', (payload) => {
      heard.push(payload);
      void sql`select ${payload}::text as when_heard`.then(done); // when heard
    });
    await sql.notify('news', 'one');
    await all;
    await unlisten();
    return heard;
  },
  // A function of the app that is not made for being asked twice.
  once: async () => {
    let calls = 0;
    const own = postgres(url, { ...options, max: 1, types: { money: { to: 1700, from: [], parse: String, serialize: (value) => {
      if (calls++) throw new Error('once is enough');
      return String(value);
    } } } });
    const [row] = await own`select ${5}::numeric as price`;
    await own.end();
    return row.price;
  },
};

const server = http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  try {
    const answer = await routes[pathname.slice(1)](searchParams.get('id'));
    response.end(JSON.stringify(answer ?? null));
  } catch (error) {
    response.writeHead(500).end(JSON.stringify({ code: error?.code, message: error?.message, stack: error?.stack }));
  }
}).listen(Number(process.env.PORT), 'localhost');
await once(server, 'listening');
