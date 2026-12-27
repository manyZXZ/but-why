import pg from 'pg';

const client = new pg.Client(process.env.DATABASE_URL);
await client.connect();
await client.query("create table players (id int primary key, name text, coins int not null); insert into players values (1, 'Ada', 100), (2, 'Bob', 50)");
await client.end();
process.stdout.write('null');
