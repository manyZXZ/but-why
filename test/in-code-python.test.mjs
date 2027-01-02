import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { findInCode } from '../dist/collector/in-code.js';
import { literalsIn, Wanted } from '../dist/collector/literals.js';

const folders = [];
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

/** Where a project of Python with these files says that the price comes from. */
async function find(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bw-code-'));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  const found = await findInCode({ text: '11.66', tag: 'span', id: '', classes: [], nth: 0, of: 1, places: [] }, { text: '11.66', locales: ['en'] }, null, '/', [root], () => true);
  return found && `${found.site.file}:${found.site.line}`;
}

const VALUE = 'PRICE = 11.66\n';

test('a file of Python that fills a database is ranked as a test is, behind the code of the app', async () => {
  for (const file of ['shop/seed.py', 'shop/seed_demo.py', 'seeds/beans.py', 'populate_shop.py', 'shop/migrations/0002_beans.py', 'alembic/versions/1a2b_beans.py',
    'shop/management/commands/demo.py', 'shop/factories.py', 'scripts/load.py']) {
    assert.equal(await find({ [file]: VALUE, 'shop/prices.py': VALUE }), 'shop/prices.py:1', file);
  }
  for (const file of ['shop/seedling.py', 'shop/factory.py']) assert.equal(await find({ [file]: VALUE }), `${file}:1`, file);
});

test('in the folders of seeds, factories and scripts a file that draws pages keeps its rank, and so do seeds of a product', async () => {
  for (const file of ['scripts/app.py', 'seeds/views.py', 'factories/views.py', 'scripts/models.py', 'factories/main.py', 'seeds/routes.py', 'routes/seeds.py', 'sunflower_seeds.py']) {
    assert.equal(await find({ [file]: VALUE }), `${file}:1`, file);
  }
  for (const file of ['seeder.py', 'shop/db_seeder.py', 'init_db.py', 'load_data.py', 'shop/sample_data.py']) {
    assert.equal(await find({ [file]: VALUE, 'shop/prices.py': VALUE }), 'shop/prices.py:1', file);
  }
});

test('in a file of Python a brace is the border of no text: what stands between two f-strings is code, HTML in a text is still read', () => {
  const kind = (code, value = 'Waiting', file = true) => literalsIn(code, new Wanted(value, value, ['en']), file ? 'tags' : true).map((literal) => literal.kind);
  const between = "def __str__(self):\n    return f'{self.code}'\n\nSTATUS = [('w', 'Waiting')]\nLIMITS = {'a': 1}\n";
  assert.deepEqual(kind(between), ['string']);
  assert.deepEqual(kind('<b>Waiting</b>'), ['text']);
  assert.deepEqual(kind('PAGE = """\n<li>{name}: Waiting</li>\n<li>Waiting {when}</li>\n"""\n'), ['text', 'text']);
  assert.deepEqual(kind("ROW = f'<td>Waiting {n}</td>'\n"), ['text']);
});
