import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BSON, Decimal128, Double, Int32, Long, ObjectId } from 'mongodb';
import { budget, documentAt, fieldOf, fieldsOf, isSame, numberOf, textOf, valueOf } from '../dist/preload/bson.js';

const raw = (value) => documentAt(Buffer.from(BSON.serialize(value)));
const told = (value, left) => valueOf(raw(value), left ?? budget()).doc;

test('a decimal has the text that the driver gives it', () => {
  const random = (n) => Math.floor(Math.random() * n), digits = (n) => Array.from({ length: n }, () => random(10)).join('');
  const texts = ['0', '-0', '0E+3', '0E-7', '1E-6176', '9.999999999999999999999999999999999E+6144', 'NaN', 'Infinity', '-Infinity', '1.10', '100', '1E+2', '0.000001', '0.0000001', '12345678901234567890123456789012345'.slice(0, 34),
    ...Array.from({ length: 2_000 }, () => `${random(2) ? '-' : ''}${digits(1 + random(17))}${random(2) ? `.${digits(1 + random(17))}` : ''}${random(3) ? '' : `E${random(2) ? '-' : '+'}${random(60)}`}`)];
  for (const text of texts) {
    const value = Decimal128.fromString(text);
    assert.deepEqual(told({ value }).value, { is: 'decimal', as: value.toString() }, text);
  }
  // Two bits that mark more digits than the type allows.
  const large = new Decimal128(Buffer.from('0000000000000000000000000000106c', 'hex'));
  assert.equal(told({ large }).large.as, large.toString());
});

test('numbers: what JSON cannot say exactly says its type', () => {
  const values = { int: new Int32(-5), safe: Long.fromNumber(Number.MAX_SAFE_INTEGER), unsafe: Long.fromString('9007199254740992'), least: Long.MIN_VALUE, zero: new Double(-0), half: 0.5, large: 1e300 };
  assert.deepEqual({ ...told(values) }, { int: -5, safe: Number.MAX_SAFE_INTEGER, unsafe: { is: 'long', as: '9007199254740992' }, least: { is: 'long', as: '-9223372036854775808' }, zero: told(values).zero, half: 0.5, large: 1e300 });
  assert.equal(numberOf(fieldOf(raw(values), 'safe')), Number.MAX_SAFE_INTEGER);
  assert.equal(textOf(fieldOf(raw(values), 'int')), null);
});

test('a field can have any name', () => {
  const value = JSON.parse('{ "__proto__": { "a": 1 }, "constructor": 2, "": 3, "a.b": 4, "$c": 5, "ş": 6 }');
  assert.deepEqual(Object.entries(told(value)).map(([name]) => name), ['__proto__', 'constructor', '', 'a.b', '$c', 'ş']);
  assert.equal(Object.getPrototypeOf(told(value)), null);
});

test('what is too much is left out as a whole, and the rest stays', () => {
  const left = { values: 10, characters: 30 };
  assert.deepEqual(JSON.parse(JSON.stringify(told({ a: Array(20).fill(1), b: 'x'.repeat(25), c: 'y'.repeat(25), d: 'z', e: 1 }, left))), { a: { omitted: true }, b: 'x'.repeat(25), c: { omitted: true }, d: 'z', e: 1 });
});

test('the same value: type and bytes', () => {
  const value = (each) => fieldOf(raw({ each }), 'each'), id = '66f000000000000000000001';
  assert.ok(isSame(value(new ObjectId(id)), value(new ObjectId(id))));
  assert.ok(!isSame(value(new ObjectId(id)), value(id)));
  assert.ok(!isSame(value(new Int32(1)), value(new Double(1))));
  assert.ok(isSame(value({ a: [1, 'x'] }), value({ a: [1, 'x'] })));
});

test('bytes that are cut off or wrong end in an error or a value, never in a loop', () => {
  const bytes = Buffer.from(BSON.serialize({ a: 'text', b: { c: [1, 2, { d: new ObjectId() }] }, e: Decimal128.fromString('1.5'), f: /a/i, g: new Date() }));
  for (let n = 0; n < 3_000; n++) {
    const broken = Buffer.from(bytes);
    for (let i = 0; i <= n % 3; i++) broken[4 + Math.floor(Math.random() * (bytes.length - 4))] = Math.floor(Math.random() * 256);
    const end = n % 2 ? Math.floor(Math.random() * bytes.length) : bytes.length;
    try {
      const whole = documentAt(broken.subarray(0, end));
      valueOf(whole, budget());
      for (const _ of fieldsOf(whole)) ;
    } catch (error) {
      assert.ok(error instanceof Error);
    }
  }
});
