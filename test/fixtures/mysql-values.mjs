// Writes many values into columns of many types and reads them again. What the database refuses is left out. Then it stays, so that the tool can be asked.
// SETTINGS: of `mysql2`, as JSON. ZONE: the time zone of the session.
import mysql from 'mysql2/promise';

const { SETTINGS = '{}', ZONE } = process.env;
const connection = await mysql.createConnection({ uri: process.env.MYSQL_URL, ...JSON.parse(SETTINGS) });
if (ZONE) await connection.query('set time_zone = ?', [ZONE]);

const numbers = [0, 1, -1, 5, 1.5, 2.5, -2.5, 2.675, 0.1 + 0.2, 41.00823974609375, 123456.789, 16777217, 1e21, 1e-7, true, false, '007', ' 12 ', '1.50', '1e3', '0.30000000000000004', 9007199254740993n, '18446744073709551615', '12abc', ''];
const texts = ['', 'a', 'A', 'a ', ' b ', 'ab\0', 'İı', 'ß', '😀', 'x'.repeat(10), 'x'.repeat(11), 5, 1.5, true, 1e21, 'b', 'x,y', 'y,x', '{"a": 1}', '1', new Date(Date.UTC(2026, 6, 27, 9))];
const at = (...parts) => new Date(Date.UTC(...parts));
const times = [at(2026, 6, 27, 9, 30), at(2026, 0, 27, 21, 30, 0, 500), at(2026, 6, 27, 20, 59, 59, 999), at(2026, 6, 27, 9, 30, 0, 499), at(1999, 5, 1, 10, 0, 0, 500), at(1971, 0, 1), at(2016, 2, 27, 0, 30), at(2100, 0, 1), '2026-07-27', '2026-07-27 23:59:59.999',
  '2026-07-27 10:00:00.1234565', '2026-07-27T10:00:00', '2026-07-27T10:00:00Z', '2026-07-27 10:00:00+05:00', '26-7-1', '2026-7-1 5:4', '20260727', '2026-02-30', '0000-00-00', '10:11', '10:11:12.5', '1:2:3', '-05:00:00', '100:00:00', '24:00:00', 2026, 26, '1999', '70', 0];
const types = {
  [['tinyint', 'tinyint(1)', 'tinyint unsigned', 'smallint', 'mediumint', 'int', 'int unsigned', 'bigint', 'bigint unsigned', 'decimal(10,2)', 'decimal(30,15)', 'decimal(5,0)', 'float', 'double', 'float(7,3)', 'year', 'bit(1)', 'bit(8)'].join('|')]: numbers,
  [['char(10)', 'varchar(10)', 'varchar(10) collate utf8mb4_bin', 'varchar(10) character set latin1', 'text', 'binary(4)', 'varbinary(10)', 'blob', "enum('a', 'b', '1')", "set('x', 'y')", 'json'].join('|')]: texts,
  [['date', 'datetime', 'datetime(3)', 'datetime(6)', 'timestamp', 'timestamp(3)', 'time', 'time(3)', 'year', 'varchar(40)'].join('|')]: times,
};

let table = 0, refused = 0;
for (const [names, values] of Object.entries(types)) for (const type of names.split('|')) {
  const name = `v${++table}`;
  await connection.query(`create table ${name} (id int primary key, v ${type} null)`);
  let id = 0;
  for (const value of [null, ...values]) for (const how of ['query', 'execute']) {
    await connection[how](`insert into ${name} (id, v) values (?, ?)`, [++id, value]).catch(() => { refused++; });
  }
  await connection.query(`select id, v from ${name}`);
  await connection.execute(`select id, v from ${name}`);
}
await connection.query("select 'done' as state");
process.stdout.write(JSON.stringify({ refused }));
setInterval(() => {}, 1_000);
