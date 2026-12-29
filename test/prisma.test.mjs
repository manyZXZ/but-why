// The shapes in which Prisma 5, 6 and 7 print an error, some shortened. test/integration/prisma.test.mjs has the real errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plain, reasonOf } from '../dist/preload/prisma.js';
import { withSecrets } from '../dist/shared/value.js';

const inCode = (call) => `
Invalid \`prisma.user.create()\` invocation in
C:\\app\\app\\api\\signup\\route.ts:14:21

  11 export async function POST(request) {
  12   const { name } = await request.json();
  13${' '}
→ 14   await prisma.user.create(${call}`;
const call = (bio) => `{
         data: {
           name: "hunter22",
           bio: ${JSON.stringify(bio)},
       +   email: String
         }
       }`;
const raw = (code, message) => `\nInvalid \`prisma.$executeRaw()\` invocation:\n\n\nRaw query failed. Code: \`${code}\`. Message: \`${message}\``;
const inRust = (error) => `\nInvalid \`prisma.user.update()\` invocation:\n\n\nError occurred during query execution:
ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(${error}), transient: false })`;

const cases = {
  'after the code up to the call': [
    inCode('\nUnique constraint failed on the fields: (`email`)'),
    'Unique constraint failed on the fields: (`email`)'],
  'after the call with its values': [
    inCode(`${call('I like tea. '.repeat(500))})\n\nArgument \`email\` is missing.`),
    'Argument `email` is missing.'],
  'after the call alone': [
    `\nInvalid \`prisma.user.create()\` invocation:\n\n${call('\n\n')}\n\n`
      + 'Unknown argument `emial`. Did you mean `email`? Available options are marked with ?.',
    'Unknown argument `emial`. Did you mean `email`?'],
  'code with a backtick': [
    '\nInvalid `all[`main`].user.create()` invocation in\nC:\\app\\a.js:1:2\n\n→ 1 all[`main`].user.create(\nThe table `users` does not exist.',
    'The table `users` does not exist.'],
  'a reason with an empty line in it': [
    inCode('\nCan\'t reach database server at `127.0.0.1:5432`\n\nPlease make sure your database server is running at `127.0.0.1:5432`.'),
    'Can\'t reach database server at `127.0.0.1:5432` Please make sure your database server is running at `127.0.0.1:5432`.'],
  'none, so the code has to do': [inCode('\n'), 'ECONNREFUSED'],
  'an error of Postgres as Rust prints it': [
    inRust('PostgresError { code: "23514", message: "new row for \\"users\\"\\nis \\\\ wrong", severity: "ERROR", '
      + 'detail: Some("Failing row contains (u2, hunter22, -5000)."), column: None, hint: None }'),
    'new row for "users" is \\ wrong'],
  'a number that Rust cannot send': [
    inRust('Error { kind: ToSql(0), cause: Some(Error { kind: ConversionError("Unable to fit integer value \'99999999999\' '
      + 'into an INT4 (32-bit signed integer)."), original_code: None, original_message: None }) }'),
    'Unable to fit integer value \'99999999999\' into an INT4 (32-bit signed integer).'],
  'raw SQL, the hint stays and the detail goes': [
    raw('42883', 'ERROR: operator does not exist: integer = text\nDETAIL: No operator\naccepts these.\nHINT: You might need to add casts.'),
    'Raw query failed. Code: `42883`. Message: `ERROR: operator does not exist: integer = text HINT: You might need to add casts.`'],
  'raw SQL, a message in Turkish': [
    raw('23502', 'Hata veren satır (n1, null, hunter22 (eski), 50) içeriyor.'),
    'Raw query failed. Code: `23502`. Message: `Hata veren satır (…) içeriyor.`'],
  'raw SQL, a key of two columns': [
    raw('23505', 'Key (lower(name), city)=(hunter22 (old), Izmir) already exists.'),
    'Raw query failed. Code: `23505`. Message: `Key (lower(name), city)=(…) already exists.`'],
  'an error without a call': [
    'Transaction API error: Unable to start a transaction in the given time.',
    'Transaction API error: Unable to start a transaction in the given time.'],
  'an error of the app, from its first line': [`first line\n\n${'x'.repeat(3000)}`, `first line ${'x'.repeat(1989)}`],
};

for (const [name, [message, reason]] of Object.entries(cases)) test(`the reason of an error: ${name}`, () => {
  assert.equal(reasonOf({ message, code: 'ECONNREFUSED' }), reason);
});

test('the reason of an error: Prisma prints a call with 100,000 rows', () => {
  const rows = `            {\n              name: "hunter22"\n            },\n`.repeat(100_000);
  const message = inCode(`{\n         data: [\n${rows}         ]\n       })\n\nArgument \`email\` is missing.`);
  assert.equal(reasonOf({ message }), 'Argument `email` is missing.');
});

test('secrets in lists, JSON and bytes are told beside what is sent of a call, all other values that are left out are not', () => {
  const field = (name, type, dbName = null, kind = 'scalar') => ({ name, type, dbName, kind }), omitted = { omitted: true };
  const models = { User: { fields: [field('id', 'Int'), field('codes', 'String', 'recovery_codes'), field('loginCodes', 'String'), field('tags', 'String'), field('config', 'Json'), field('tokenHash', 'Bytes'), field('apiKeys', 'ApiKey', null, 'object')] },
    ApiKey: { fields: [field('id', 'Int'), field('value', 'String'), field('scopes', 'String')] } };
  const told = (args, result) => withSecrets({ t: 'objects', args: plain(args, 'User', models, 'arguments').data, result: plain(result, 'User', models, 'row').data, truncated: false });
  const row = { id: 1, codes: ['K7P2-1111'], tags: ['red'], config: { host: 'mail.x', password: 'horse-1' }, tokenHash: new Uint8Array([0xab, 1]), apiKeys: [{ id: 1, value: 'x', scopes: ['read'] }] };
  const read = told({ where: { id: 1 } }, row);
  assert.deepEqual(read.result, { ...row, codes: omitted, tags: omitted, config: omitted, tokenHash: omitted, apiKeys: [{ id: 1, value: 'x', scopes: omitted }] });
  assert.deepEqual(read.secrets, ['K7P2-1111', 'horse-1', 'ab01', 'qwE']);
  const wrote = told({ data: { id: 1, loginCodes: { set: ['WRIT-1111'] }, tags: { push: 'sent' }, config: { smtp: { password: 'WRIT-2222' } } }, select: { id: true, tokenHash: true } }, { id: 1 });
  assert.deepEqual([wrote.secrets, wrote.moreSecrets], [['WRIT-1111', 'WRIT-2222'], undefined]);
});
