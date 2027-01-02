import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { projectOf, pythonPackagesOf } from '../dist/command/python-packages.js';

const folders = [];
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

async function project(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bw-packages-'));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}
const of = async (files) => pythonPackagesOf(await project(files)).sort();

test('requirements: versions, extras, other files, comments and names that the tool does not know', async () => {
  assert.deepEqual(await of({
    'requirements.txt': '# flask==3.1.3\r\n-r base.txt\r\n--requirement=more/web.txt\r\n-e .\r\nrequests==2.0\r\nasyncpg >= 0.30  # pymysql\r\n',
    'base.txt': 'Django==6.1.4\npsycopg[binary]>=3\n-r requirements.txt\n',
    'more/web.txt': 'MySQLclient\nfastapi ; python_version >= "3.11"\n',
  }), ['asyncpg', 'django', 'fastapi', 'mysqlclient', 'psycopg']);
  assert.deepEqual(await of({ 'requirements-dev.txt': 'PyMySQL @ https://example.com/p.whl\n' }), ['pymysql']);
  assert.deepEqual(await of({ 'requirements.txt': Buffer.from('\ufeffDjango==6.1.4\r\n', 'utf16le') }), ['django'], 'as `pip freeze >` of PowerShell writes it');
});

test('pyproject.toml: the lists of the project, its groups and the tables of Poetry', async () => {
  assert.deepEqual(await of({ 'pyproject.toml': `[project]
name = "motor"
description = "not asyncpg"
dependencies = [
  "Django==6.1.4", # "flask"
  "psycopg[binary]>=3",
]
keywords = ["pymongo"]
[project.optional-dependencies]
mysql = ['PyMySQL>=1']
[dependency-groups]
dev = ["aiosqlite"]
` }), ['aiosqlite', 'django', 'psycopg', 'pymysql']);
  assert.deepEqual(await of({ 'pyproject.toml': `[tool.poetry.dependencies]
python = "^3.11"
flask = "^3.1"
psycopg2-binary = { version = "2.9", extras = [
  "x" ] }
[tool.poetry.group.dev.dependencies]
asyncpg = "*"
[tool.poetry.dependencies.fastapi]
version = "*"
` }), ['asyncpg', 'fastapi', 'flask', 'psycopg2-binary']);
});

test('the nearest folder with one of these files counts, and a folder without any has none', async () => {
  const root = await project({ 'requirements.txt': 'flask\n', 'app/web/main.py': '' });
  assert.deepEqual(pythonPackagesOf(path.join(root, 'app', 'web')), ['flask']);
  assert.deepEqual(await of({ 'main.py': '' }), []);
});

test('the nearest project file says which kind of project it is, and with both kinds the command does', async () => {
  const root = await project({ 'requirements.txt': 'django\n', 'web/package.json': '{}', 'both/package.json': '{}', 'both/pyproject.toml': '' });
  const kind = (folder, command = 'npm') => projectOf(path.join(root, folder), command);
  assert.deepEqual([kind('.'), kind('web', 'python'), kind('both'), kind('both', 'node_modules/.bin/vite')], ['python', 'node', 'node', 'node']);
  for (const command of ['python', 'python3', 'python3.15', 'py', 'flask', 'uvicorn', 'gunicorn', 'hypercorn', 'daphne', 'waitress-serve', 'django-admin', 'fastapi', 'uv', 'poetry', 'pipenv', 'pdm',
    'hatch', 'C:\\\\x y\\\\Python.EXE', '/usr/bin/python3']) assert.equal(kind('both', command), 'python', command);
});

test('files that are too large or too many are left, and nothing is thrown', async () => {
  assert.deepEqual(await of({ 'requirements.txt': 'flask\n'.repeat(130_000) }), ['flask']);
  assert.deepEqual(await of({ 'requirements.txt': '-r big.txt\nflask\n', 'big.txt': 'django\n'.repeat(200_000) }), ['flask'], 'over 1 MB');
  const chain = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i ? `${i}.txt` : 'requirements.txt', `-r ${i + 1}.txt\n${i === 5 ? 'flask' : i === 15 ? 'django' : ''}\n`]));
  assert.deepEqual(await of(chain), ['flask']);
  const started = performance.now();
  await of({ 'pyproject.toml': `[a${' '.repeat(100_000)}b\nx = ${'"\\'.repeat(100_000)}\n` });
  assert.ok(performance.now() - started < 2_000, 'slow TOML');
});

test('texts over several lines and the names of groups are no packages', async () => {
  assert.deepEqual(await of({ 'pyproject.toml': '[project]\ndescription = """\n[project]\ndependencies = ["asyncpg"]\n"""\ndependencies = ["django"]\n[dependency-groups]\na = [{include-group = "flask"}]\n' }), ['django']);
});

test('without any project file the command says it, and more commands start Python', async () => {
  const root = await project({ 'main.py': '', 'both/package.json': '{}', 'both/requirements.txt': '' });
  assert.deepEqual([projectOf(root, 'python'), projectOf(root, 'npm')], ['python', 'node']);
  for (const command of ['./manage.py', 'uvx', 'granian']) assert.equal(projectOf(path.join(root, 'both'), command), 'python', command);
});
