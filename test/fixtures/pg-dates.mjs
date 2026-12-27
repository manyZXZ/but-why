// An app that has its own way to read `timestamp` and `date`, and to send dates. Prints what Postgres holds, as text.
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
const inUtc = (text) => new Date(`${text.replace(' ', 'T')}${text.includes(':') ? '' : 'T00:00:00'}Z`);
const local = { getTypeParser: pg.types.getTypeParser };
const READ = "select $1::timestamp as at, $1::date as day, $1::timestamptz as moment";
const HELD = 'select $1::timestamp::text as at, $1::date::text as day';
// Late in the evening, in summer: the day is another one in UTC, or in New York.
const given = '2026-07-27 23:30:00';

const pool = new pg.Pool({ connectionString, max: 1 });
const read = async (how, from = pool) => {
  await from.query({ text: `${READ} -- ${how}`, values: [given] });
};
await read('as pg does');
// The first is before Christ. Postgres gets them back as `pg` has read them.
const { rows: [far] } = await pool.query("select '0044-03-15 12:00:00 BC'::timestamp as past, '12026-07-27 12:00:00'::timestamp as future -- far, read");
const { rows: [same] } = await pool.query("select $1::timestamp = '0044-03-15 12:00:00 BC' as past, $2::timestamp = '12026-07-27 12:00:00' as future -- far, sent", [far.past, far.future]);

const { builtins } = pg.types;
let calls = 0;
pg.types.setTypeParser(builtins.TIMESTAMP, (text) => { calls++; return inUtc(text); });
pg.types.setTypeParser(builtins.DATE, inUtc);
await read('in UTC');
await read('in UTC again');
await pool.query({ text: `${READ} -- types of the query`, values: [given], types: { getTypeParser: (type) => (type === builtins.DATE ? (text) => text : inUtc) } });

const strict = (text) => {
  if (text !== given) throw new Error(`What is ${text}?`);
  return new Date(2026, 6, 27, 23, 30);
};
pg.types.setTypeParser(builtins.TIMESTAMP, strict);
await read('strict');

// One function for both, as in many apps: JavaScript takes a day alone as UTC, and a day with a time as local.
const plain = (text) => new Date(text);
for (const type of [builtins.DATE, builtins.TIMESTAMP]) pg.types.setTypeParser(type, plain);
await read('plain');

const sent = new Date(Date.UTC(2026, 6, 27, 20, 30));
const held = [];
for (const parseInputDatesAsUTC of [false, true]) {
  pg.defaults.parseInputDatesAsUTC = parseInputDatesAsUTC;
  held.push((await pool.query(`${HELD} -- sent`, [sent])).rows[0]);
}
await pool.end();
process.stdout.write(JSON.stringify({ held, calls, same }));
