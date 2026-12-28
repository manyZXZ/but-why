// Runs the generated statements, each one on the same tables, and tells which ones ran and what all tables held afterwards.
import mysql from 'mysql2/promise';
import { statementsFor } from '../support/statements.mjs';
import { dice } from '../support/truth.mjs';

const { MYSQL_URL: uri, COUNT, SEED } = process.env, connection = await mysql.createConnection({ uri }), { one } = dice(3);
const [names] = await connection.query("/* look */ select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'");
const look = async () => {
  const rows = {};
  for (const { name } of names) [rows[name]] = await connection.query(`/* look */ select * from ${name}`);
  return rows;
};

const before = await look(), ran = [], wrong = [];
for (const { text, params = [] } of statementsFor('mysql', Number(COUNT), Number(SEED))) {
  await connection.beginTransaction();
  try {
    // The two methods write dates and long numbers in their own ways.
    await connection[one(['query', 'execute'])](one([true, false]) ? { sql: text, values: params, rowsAsArray: true } : text, params);
    ran.push({ text, after: await look() });
  } catch (error) {
    if (/syntax|doesn't exist/.test(error.message)) wrong.push(`${text}\n    ${error.message}`);
  }
  await connection.rollback();
}
await connection.end();
console.log(JSON.stringify({ before, ran, wrong }));
