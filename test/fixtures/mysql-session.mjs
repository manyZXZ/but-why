// Runs texts on connections that have settings of their own. CONNECTIONS: a list of { options, texts }.
import mysql from 'mysql2/promise';

const uri = process.env.MYSQL_URL;
for (const { options, texts } of JSON.parse(process.env.CONNECTIONS)) {
  const connection = await mysql.createConnection({ uri, ...options });
  for (const text of texts) await connection.query(text);
  await connection.query("select 'done' as d");              // it introduces the name that the connection has now
  await connection.end();
}
const last = await mysql.createConnection(uri);
await last.query("select 'the end' as e");
setInterval(() => {}, 1_000);
