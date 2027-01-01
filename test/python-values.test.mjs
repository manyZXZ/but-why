import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stored } from '../dist/preload/pg.js';
import { unpacked, withSecrets } from '../dist/shared/value.js';

const { BUT_WHY_PYTHON, BUT_WHY_PYTHON_OLD } = process.env;
const pythons = [['the newest Python', BUT_WHY_PYTHON, 'BUT_WHY_PYTHON'], ['the oldest Python', BUT_WHY_PYTHON_OLD, 'BUT_WHY_PYTHON_OLD']]
  .map(([name, python, variable]) => ({ name, python, skip: python ? false : `no Python: set ${variable} to its program` }));
const HARNESS = `
import json, sys
sys.path.insert(0, sys.argv[1])
from values import packed
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from enum import Enum, IntEnum
from uuid import UUID
from zoneinfo import ZoneInfo

class Loud:
    def __str__(self): raise SystemExit('the object of the app was called')
    __repr__ = __str__
    def __iter__(self): raise SystemExit('the object of the app was walked')

class Text(str):
    __str__ = Loud.__str__

class Rows(list):
    __iter__ = Loud.__iter__

class Color(str, Enum):
    RED = 'red'

class Size(IntEnum):
    BIG = 3

def deep(levels):
    value = []
    for _ in range(levels):
        value = [value]
    return value

sys.stdout.write(json.dumps([packed(eval(one)) for one in json.loads(sys.stdin.read())], allow_nan=False))
`;
const folder = fileURLToPath(new URL('../src/python/_but_why', import.meta.url));
const packedBy = (python, expressions) => JSON.parse(execFileSync(python, ['-I', '-c', HARNESS, folder], { input: JSON.stringify(expressions), encoding: 'utf8', maxBuffer: 1 << 26 }));

const lists = (levels) => (levels > 1 ? [lists(levels - 1)] : []);
/** What stands for a part that nobody can tell, deeper than the collector looks. */
const unknown = () => lists(12);

const CASES = [
  ['None', null], ['True', true], ['7', 7], ['2**53', 9007199254740992], ['2**53 + 1', '9007199254740993'], ['10**16', '10000000000000000'], ['-10**16', '-10000000000000000'],
  ['10**5000', { omitted: true }], ['1.5', 1.5], ["float('nan')", 'NaN'], ["float('inf')", 'Infinity'], ["float('-inf')", '-Infinity'],
  ["Decimal('12.50')", '12.50'], ['datetime(2026, 1, 1, 10)', '2026-01-01 10:00:00'], ['datetime(2026, 1, 1, 10, tzinfo=timezone(timedelta(hours=3)))', '2026-01-01 10:00:00+03:00'],
  ["datetime(2026, 1, 1, 10, tzinfo=ZoneInfo('UTC')) if sys.platform != 'win32' else datetime(2026, 1, 1, 10, tzinfo=timezone.utc)", '2026-01-01 10:00:00+00:00'],
  ['date(2026, 1, 2)', '2026-01-02'], ['time(9, 5)', '09:05:00'], ['timedelta(seconds=5)', { omitted: true }],
  ["UUID('12345678-1234-5678-1234-567812345678')", '12345678-1234-5678-1234-567812345678'],
  ["b'\\x01'", { omitted: true, hex: '01' }], ["bytearray(b'\\x01')", { omitted: true, hex: '01' }], ["memoryview(b'\\x01\\x02')", { omitted: true, hex: '0102' }],
  ["b'x' * 50001", { omitted: true, cut: true }],
  ["{'a': 1}", { omitted: true, was: { a: 1 } }], ["[1, (2, 10**16), {3}, b'\\x01', Decimal('1.0')]", { omitted: true, was: [1, [2, '10000000000000000'], [3], ['01', 'AQ'], '1.0'] }],
  ["{1: float('nan'), True: None}", { omitted: true, was: { 1: null } }],
  ["'a' * 2000", 'a'.repeat(2000)], ["'a' * 2001", { omitted: true, was: 'a'.repeat(2001) }], ["'\\U0001F600' * 1001", { omitted: true, was: '😀'.repeat(1001) }],
  ["'a' * 100001", { omitted: true, cut: true }], ["['a' * 60000, 'b' * 60000]", { omitted: true, cut: true }], ['list(range(100000))', { omitted: true, cut: true }],
  ["'x\\ud800y'", 'x�y'], ["'\\ud83d\\ude00'", '😀'], ["{'\\ud800': ['\\udfff']}", { omitted: true, was: { '�': ['�'] } }],
  ["Text('hello')", 'hello'], ["Rows([1, 2])", { omitted: true, was: [1, 2] }], ['Color.RED', 'red'], ['Size.BIG', 3],
  ['Loud()', { omitted: true }], ["{'password': Loud()}", { omitted: true, was: { password: unknown() } }], ['object()', { omitted: true }], ['deep(5)', { omitted: true, was: [[[[[[]]]]]] }], ['deep(40)', { omitted: true, was: lists(13) }],
  ["{(1, 2): 'kept'}", { omitted: true, was: { '?0': 'kept' } }], ["[10**5000, 'kept']", { omitted: true, was: [unknown(), 'kept'] }],
  ["[b'ab\\x00']", { omitted: true, was: [['616200', 'YWIA', 'ab']] }],
  ["[None] * 100000", { omitted: true, cut: true }], ["[True] * 100000", { omitted: true, cut: true }], ["[''] * 100000", { omitted: true, cut: true }],
  ["Decimal('0E-8')", '0.00000000'], ["Decimal('1E-8')", '0.00000001'], ["Decimal('1E+999999')", '1E+999999'], ["Decimal('1E-999999')", '1E-999999'], ["Decimal('NaN')", 'NaN'],
];

class Unknown {}

/** How long the JSON of a value is, and whether it was cut. */
const SIZES = [
  ["{'password': 'abc123xyz', 'rows': [{'id': i, 'name': 'abc', 'ok': True} for i in range(1900)]}", false],
  ["{f'k{i}': i for i in range(5000)}", false], ["['word%d' % i for i in range(8000)]", false],
  ["[None] * 30000", true], ["[False] * 30000", true], ["[''] * 40000", true], ["[[]] * 40000", true], ["[0.1234567890123456] * 10000", true], ["[123456789012345] * 10000", true],
  ["[object()] * 5000", true], ["[object()] * 3000", false], ["[b'x' * 100] * 500", true], ["{'k' * 100 + str(i): 1 for i in range(1000)}", true],
];

/** Shapes of every size: the longest that is not cut comes near to 100,000 letters and never over it. */
const SHAPES = `
import json, sys
sys.path.insert(0, sys.argv[1])
from values import packed
shapes = {
    'rows': lambda n: {'password': 'abc123xyz', 'rows': [{'id': i, 'name': 'abc', 'ok': True} for i in range(n)]},
    'products': lambda n: {'api_key': 'k9k9k9k9k9', 'products': [{'id': i, 'title': 'Bowl', 'price': 12.5, 'stock': 3} for i in range(n)]},
    'points': lambda n: {'password': 'abc123xyz', 'points': [{'x': i % 10, 'y': 7} for i in range(n)]},
    'none keys': lambda n: [{None: 1, True: 2, (1,): 3} for _ in range(n)],
    'texts': lambda n: ['a"b' * 5 for _ in range(n)],
    'bytes': lambda n: [bytes([255]) * 10 for _ in range(n)],
    'unknown': lambda n: [object() for _ in range(n)],
}
results = {}
for label, make in shapes.items():
    low, high = 1, 60000
    while low < high:
        middle = (low + high + 1) // 2
        low, high = (low, middle - 1) if 'cut' in packed(make(middle)) else (middle, high)
    results[label] = len(json.dumps(packed(make(low))['was'], ensure_ascii=False, separators=(',', ':')))
print(json.dumps(results))
`;

for (const { name, python, skip } of pythons) {
  test(`a value is cut when its JSON is longer than 100,000 letters and not before (${name})`, { skip }, () => {
    const results = JSON.parse(execFileSync(python, ['-I', '-c', SHAPES, folder], { encoding: 'utf8' }));
    for (const [label, letters] of Object.entries(results)) assert.ok(letters > 99_000 && letters <= 100_000, `${label}: ${letters}`);
  });

  test(`nothing longer than 100,000 letters is sent, and nothing much shorter is cut (${name})`, { skip }, () => {
    const results = packedBy(python, SIZES.map(([expression]) => expression));
    for (const [i, [expression, isCut]] of SIZES.entries()) {
      assert.equal(results[i].cut === true, isCut, expression);
      assert.ok(JSON.stringify(results[i].was ?? null).length <= 100_000, expression);
    }
  });

  test(`values are packed for the collector (${name})`, { skip }, () => {
    const results = packedBy(python, CASES.map(([expression]) => expression));
    for (const [i, [expression, wanted]] of CASES.entries()) assert.deepEqual(results[i], wanted, expression);
  });

  test(`the collector makes of a packed value what a Node app makes of the same one (${name})`, { skip }, () => {
    const values = [
      ["'plain'", 'plain'], ['7', 7], ['True', true], ['None', null], ['10**16', 10n ** 16n], ["float('nan')", NaN],
      ["'hunter2secret'", 'hunter2secret'], ["'k3y' * 800", 'k3y'.repeat(800)], ["'a' * 200000", 'a'.repeat(200000)], ["b'\\x01\\x02secret'", Buffer.from('\x01\x02secret', 'latin1')],
      ["{'password': 'abc123xyz', 'name': 'Bowl'}", { password: 'abc123xyz', name: 'Bowl' }], ["[{'api_key': 'k9k9k9k9k9'}]", [{ api_key: 'k9k9k9k9k9' }]],
      ["['tok-123456']", ['tok-123456']], ["{'n': {'token': 10**16}}", { n: { token: 10n ** 16n } }],
      ["{'password': 'abc123xyz', 'tree': deep(13)}", { password: 'abc123xyz', tree: lists(14) }],
      ["{'password': 'abc123xyz', 'seen': timedelta(1)}", { password: 'abc123xyz', seen: new Unknown() }], ["{'password': timedelta(1)}", { password: new Unknown() }],
      ["{'title': timedelta(1)}", { title: new Unknown() }], ["{'token': b'topsecret99\\x00'}", { token: Buffer.from('topsecret99\0') }], ["[b'\\xff\\xfe\\xfd']", [Buffer.from([255, 254, 253])]],
      ["Decimal('0E-8')", '0.00000000'], ["Decimal('1E-8')", '0.00000001'], ["{'pin': Decimal('1E-8')}", { pin: '0.00000001' }],
    ];
    const results = packedBy(python, values.map(([expression]) => expression));
    for (const column of ['password', 'settings']) {
      for (const [i, [expression, value]] of values.entries()) {
        const event = (param, cell) => ({ t: 'sql', text: `update users set ${column} = $1`, params: [param], fields: [{ name: column }], rows: [[cell]], truncated: false });
        const one = results[i];
        assert.deepEqual(unpacked({ ...event(one, one), packed: true }), withSecrets(event(stored(value), stored(value))), `${column}: ${expression}`);
      }
    }
  });
}
