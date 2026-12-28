// Reads and sends dates with postgres.js, as it does it by itself and with ways of the app's own. Prints what Postgres holds, as text.
import postgres from './postgres-js.mjs';

// The clock of the session is not that of the app.
const options = { max: 1, onnotice() {}, connection: { TimeZone: 'Asia/Tokyo' } };
// Late in the evening, in summer: the day is another one in UTC, or in New York.
const given = '2026-07-27 23:30:00', instant = new Date(Date.UTC(2026, 6, 27, 23, 30));
const inUtc = (text) => new Date(`${text.replace(' ', 'T')}${text.includes(':') ? '' : 'T00:00:00'}Z`);

const read = (sql, how) => sql.unsafe(`select '${given}'::timestamp as at, '${given}'::date as day, '${given}'::timestamptz as moment -- ${how}`);
const held = {};
const send = async (sql, how, value) => {
  const [row] = await sql.unsafe(`select $1::timestamp::text as at, $2::date::text as day -- ${how}`, [value, value]);
  held[how] = [row.at, row.day];
};

const sql = postgres(process.env.DATABASE_URL, options);
await read(sql, 'by itself');
await send(sql, 'an instant', instant);
await send(sql, 'a text', given);
await send(sql, 'a moment', sql.typed(instant, 1184));
const own = postgres(process.env.DATABASE_URL, { ...options, types: { date: { to: 1114, from: [1082, 1114], serialize: String, parse: inUtc } } });
await read(own, 'in UTC');
await send(own, 'a text, own', given);
await Promise.all([sql.end(), own.end()]);
process.stdout.write(JSON.stringify(held));
