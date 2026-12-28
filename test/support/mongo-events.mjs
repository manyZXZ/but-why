import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { until } from './app.mjs';

/** The text of an `_id`. Of an ObjectId that a test has made, only its number; of another one, `new`. */
const plain = (value) => (value?.is === 'objectId' ? (/^0{12}/.test(value.as) ? Number(value.as) : 'new') : value?.as ?? value);
const counts = ({ matched, changed, removed }) => (removed === null ? `${matched ?? '?'}/${changed ?? '?'}` : `${removed}`);
/** `update 1: 1/1`: what a write did, to which `_id`, and how many documents it found and changed (or removed). `+`: it has made the document. */
export const writeWords = (write) => `${write.does}${write.many ? ' many' : ''} ${write.row === null ? '?' : plain(write.row)}${write.rowIsNew ? '+' : write.rowIsNew === null ? '(+)' : ''}${write.does === 'insert' ? '' : `: ${counts(write)}`}${write.returned ? ` ${write.returned}` : ''}`;
/** One line for each operation, with its error or the number of documents that came back. */
export const words = ({ does, collection, writes, docs, shape, truncated, error }) =>
  [`${does} ${collection}`, (writes.length > 20 ? [...writes.slice(0, 2), ...writes.slice(-1)] : writes).map(writeWords).join(', '), docs.length || !writes.length ? `${docs.length}${truncated ? ' and more' : ''} ${shape}` : '', error?.code].filter(Boolean).join(' | ');

/** Opens a path and waits for all that the tool sends about it: `docs` and `tx` events in their order. */
export async function visit(app, address) {
  const answer = await app.get(address);
  assert.equal(answer.status, 200, answer.body);
  const isMine = (type) => (event) => event.t === type && event.id === answer.requestId;
  await until(() => app.events.some(isMine('response')), `the end of ${address}`);
  const events = app.events.slice(app.events.findIndex(isMine('request')), app.events.findIndex(isMine('response')));
  return { ...answer, json: JSON.parse(answer.body), docs: events.filter((event) => event.t === 'docs' && event.requestId === answer.requestId), tx: events.filter((event) => event.t === 'tx') };
}

/** What the events say, by the name of the step in the script that their line belongs to: `await does('name', …`, or a mark at its end, `// name`. */
export function byStep(file, events) {
  const lines = readFileSync(`test/fixtures/${file}`, 'utf8').split('\n'), steps = {};
  for (const event of events) {
    if (event.t !== 'docs') continue;
    const line = event.site?.file === `test/fixtures/${file}` ? event.site.line : 0;
    let first = line;
    // A step of several lines is indented.
    while (first > 1 && /^\s/.test(lines[first - 1])) first--;
    const name = /\bdoes\(['`]([^'`$]*)/.exec(lines[first - 1])?.[1].trim() ?? /\/\/ (.*)$/.exec(lines[line - 1])?.[1] ?? `line ${line}`;
    (steps[name] ??= []).push(words(event));
  }
  return Object.fromEntries(Object.entries(steps).map(([name, all]) => [name, all.reduce((said, each) => {
    if (said.at(-1)?.each === each) said.at(-1).times++;
    else said.push({ each, times: 1 });
    return said;
  }, []).map(({ each, times }) => (times > 1 ? `${times} x ${each}` : each)).join('; ')]));
}
