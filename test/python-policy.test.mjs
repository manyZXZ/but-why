import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Who gets the tool's script and who an answer: the Python code says it for the same examples as the TypeScript, see test/page.test.mjs.
const { BUT_WHY_PYTHON, BUT_WHY_PYTHON_OLD } = process.env;
const pythons = [[BUT_WHY_PYTHON, 'BUT_WHY_PYTHON'], [BUT_WHY_PYTHON_OLD, 'BUT_WHY_PYTHON_OLD']].map(([python, variable]) => ({ python, skip: python ? false : `no Python: set ${variable} to its program` }));
const file = fileURLToPath(new URL('fixtures/page-cases.json', import.meta.url));
const { about, ...cases } = JSON.parse(readFileSync(file, 'utf8'));

const SAYS = `
import json, sys
from _but_why import policy

def headers(one):
    return policy.headers_of(pairs(one))

def pairs(one):
    return [tuple(line.split(': ', 1)) for line in one['headers']]

def client(one):
    return one.get('client', '127.0.0.1')

def line(one):
    said = policy.line_for(headers(one), client(one), one['port'])
    return said and dict(zip(('other', 'name', 'own'), said))

def place(one):
    start = one['start'].encode('latin-1')
    at = policy.place_in(start, one['complete'])
    if 'then' in one and policy.place_in(start + one['rest'].encode('latin-1'), True) != one['then']:
        return 'another place at the end'
    return at

rules = {
    'hostAt': lambda one: policy.host_at(one['protocol'], one['host']),
    'isLocalName': lambda one: policy.is_local_name(one['name']),
    'nonceFor': lambda one: policy.nonce_for(one['policies'], one['origin']),
    'mayAsk': lambda one: policy.may_ask(one['policies'], one['origin']),
    'mayReach': lambda one: policy.may_reach(one['policies'], one['address']),
    'isForeign': lambda one: policy.is_foreign(headers(one)),
    'isOwnForm': lambda one: policy.is_own_form(headers(one)),
    'opensPage': lambda one: policy.opens_page(one['method'], headers(one)),
    'isLocal': lambda one: policy.is_local(headers(one), client(one)),
    'getsScript': lambda one: policy.gets_script(one['method'], headers(one), client(one)),
    'isAsset': lambda one: policy.is_asset(headers(one)),
    'isOfOtherPage': lambda one: policy.is_of_other_page(headers(one), one['port']),
    'originOf': lambda one: policy.origin_of(headers(one), one['scheme']),
    'lineFor': line,
    'isOwn': lambda one: policy.is_own(one['path']),
    'isApi': lambda one: policy.is_api(one['method'], one['path']),
    'mayEnter': lambda one: policy.may_enter(one['method'], one['path'], headers(one), client(one)),
    'tokenOf': lambda one: policy.token_of(one['key']),
    'hasPageKey': lambda one: policy.has_page_key(one.get('token') if 'token' in one else policy.token_of(one['key']), headers(one)),
    'isPage': lambda one: policy.is_page(pairs(one)),
    'placeIn': place,
}
with open(sys.argv[1], encoding='utf-8') as file:
    cases = json.load(file)
print(json.dumps({rule: [says(one) for one in cases[rule]] for rule, says in rules.items()}))
`;
const MORE = `
import json
from _but_why import policy
here = {'host': 'localhost:3000'}
page = b'<html ' + b'a' * 100_000
print(json.dumps([
    policy.is_api('POST', '/__but-why/api/page\\n'),         # WSGI gives the path with every %0A already read
    policy.is_api('POST', '/__but-why/api/\\u00e7'),
    policy.is_local(here, ''), policy.is_local(here, None),
    policy.is_foreign({**here, 'origin': 'http://localhost:' + '9' * 5_000}),
    policy.is_of_other_page({'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'referer': 'http://localhost:5173/'}, None),
    policy.has_page_key(policy.token_of('a'), {'x-but-why-key': '\\ud800'}),
    policy.place_in(page, False), policy.place_in(page, True), policy.place_in(b'<!--' * 25_000, True),
]))
`;
const source = fileURLToPath(new URL('../src/python', import.meta.url));
/** Not through PYTHONPATH: there Python finds `sitecustomize.py`, which takes its folder out of the path again. */
const run = (python, code, ...args) => JSON.parse(execFileSync(python, ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(source)})\n${code}`, ...args], { encoding: 'utf8',
  env: { ...process.env, PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1' } }));

for (const [i, { python, skip }] of pythons.entries()) {
  const name = i ? ', in the oldest Python' : '';
  test(`a page and a request mean to the Python code what they mean to the TypeScript${name}`, { skip }, () => {
    const said = run(python, SAYS, file);
    assert.deepEqual(Object.keys(said).sort(), Object.keys(cases).sort(), 'every rule is asked');
    const wrong = Object.entries(cases).flatMap(([rule, list]) => list.flatMap((one, i) => {
      const is = 'python' in one ? one.python : one.is;
      return JSON.stringify(said[rule][i]) === JSON.stringify(is) ? [] : [`${rule} ${JSON.stringify(one)}: ${JSON.stringify(said[rule][i])}`];
    }));
    assert.deepEqual(wrong, []);
  });

  test(`what only Python can be given: a path that is already decoded, no address, no port, endless numbers${name}`, { skip }, () => {
    assert.deepEqual(run(python, MORE), [false, false, false, false, true, false, false, null, 0, 0]);
  });
}
