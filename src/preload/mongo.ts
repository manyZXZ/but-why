import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DocsEvent } from '../shared/docs.js';
import type { Failure, MongoWatch } from '../shared/protocol.js';
import { bufferOf, documentAt, elementsOf, fieldsOf, numberOf, textOf } from './bson.js';
import { current, originOf, takeCall, tick, type Call } from './context.js';
import { quietly } from './guard.js';
import { send, sendLater } from './link.js';
import { told, type Opened, type Told } from './mongo-events.js';
import { databaseOf, findRows, type Client } from './mongo-reader.js';
import { noteWrite, writeBegins, writeEnds, type Flight } from './mongo-rows.js';
import { framesOf, projectRoot, siteFromFrames } from './site.js';

interface Session { transaction: object; inTransaction(): boolean }
/** What the tool knows of a cursor. `opened`: the command behind it, null while there is none or when it is of no interest. `count`: its documents that were told. */
interface Cursor { call: Call; opened: Opened | null; count: number; isFull: boolean }
/** One operation of the driver while it runs. `sent`: the last message with it, `got`: the answer to that. `times`: how often it was sent. */
interface Running { client: Client; require: NodeJS.Require; call: Call; transaction: object | null; isInside: boolean; cursor: Cursor | null; isMore: boolean;
  sent: { id: number; parts: Buffer[]; name: string } | null; got: Buffer | null; times: number; flight: Flight | null; error: unknown; isOver: boolean }

const MOST = 200;                                            // documents of one cursor
const READS = ['find', 'aggregate', 'distinct', 'count', 'getMore'], ENDS = ['commitTransaction', 'abortTransaction'];
const WRITES = ['insert', 'update', 'delete', 'findAndModify', 'findandmodify', 'bulkWrite'];
/** By the first word of a message. While an operation runs, its connection may send others too, to sign in for example. */
const WATCHED = new Set([...READS, ...WRITES, ...ENDS]);

const running = new AsyncLocalStorage<Running | undefined>();
const cursors = new WeakMap<object, Cursor>();
const more = new WeakMap<object, Cursor>();                  // by operation
let opening: Cursor | undefined;                             // the operation that begins next opens it

/**
 * The line that asks. What stands in the stack without an `await` before it runs right now, so it counts more than the caller that a library above
 * has noted. What only waits for an answer counts less.
 */
export function callNow(): Call {
  const { call, requestId } = current(), frames = framesOf();
  if (!call) return takeCall(frames);
  const first = frames.findIndex(({ script }) => script?.isAsync());
  return siteFromFrames(first < 0 ? frames : frames.slice(0, first), projectRoot) ? takeCall(frames) : { ...call, requestId };
}

/** A cursor was made in the code. */
export function cursorMade(cursor: object): void {
  cursors.set(cursor, { call: callNow(), opened: null, count: 0, isFull: false });
}

/** The operation that begins now, in the same moment, asks for its first documents. */
export function cursorOpens(cursor: object): void {
  opening = cursors.get(cursor);
}

/** This operation will bring its next documents. */
export function cursorGoesOn(cursor: object, operation: object): void {
  const known = cursors.get(cursor);
  if (known) more.set(operation, known);
}

/** An operation of the driver begins. Between `enter` and `leave` the driver starts to work on it, and all that it sends and gets for that belongs to it. */
export function watchOperation(client: object, operation: object, require: NodeJS.Require): MongoWatch {
  const next = more.get(operation), cursor = next ?? opening ?? null, { session } = operation as { session?: Session | null };
  opening = undefined;
  const call = cursor ? { ...cursor.call, requestId: cursor.call.requestId ?? current().requestId } : callNow();
  const mine: Running = { client: client as Client, require, call, transaction: session?.transaction ?? null, isInside: session?.inTransaction() ?? false, cursor, isMore: next !== undefined,
    sent: null, got: null, times: 0, flight: null, error: null, isOver: false };
  let before: Running | undefined;
  return {
    enter: () => {
      before = running.getStore();
      running.enterWith(mine);
    },
    leave: () => { running.enterWith(before); },
    failed: (error) => { mine.error = error; },
    done: () => { quietly(() => finish(mine)); },
  };
}

/** The driver sends this message: a header, a byte, the command and the lists that belong to it. */
export function messageSent(id: number, buffers: Uint8Array[]): void {
  const mine = running.getStore();
  if (!mine || mine.isOver) return;
  const parts = buffers.slice(2).map(bufferOf), name = fieldsOf(documentAt(parts[0]!)).next().value?.[0] ?? '';
  if (!WATCHED.has(name)) return;
  writeEnds(mine.flight);
  const flight = WRITES.includes(name) ? writeBegins(() => told(name, parts, null, null, null, 0, false)) : null;
  Object.assign(mine, { sent: { id, parts, name }, got: null, times: mine.times + 1, flight });
}

/** An answer has come. `id`: of the message that it answers. */
export function messageGot(id: number, bytes: Uint8Array): void {
  const mine = running.getStore();
  if (mine && !mine.isOver && mine.sent?.id === id) mine.got = bufferOf(bytes);
}

function finish(mine: Running): void {
  const { sent, got, cursor, flight } = mine, isAgain = mine.times > 1;
  writeEnds(flight);
  // The connection that an operation has opened keeps it for as long as it lives.
  Object.assign(mine, { isOver: true, sent: null, got: null, flight: null });
  if (!sent) return;                                         // the server has never heard of it
  if (ENDS.includes(sent.name)) return tellEnd(mine, sent.name === 'commitTransaction', got);
  if (cursor?.isFull || (mine.isMore && !cursor?.opened)) return;
  const parts = told(sent.name, sent.parts, got, got ? null : failureOf(mine.error), mine.isMore ? cursor!.opened : null, MOST - (cursor?.count ?? 0), mine.isInside), [first] = parts;
  if (cursor && first && (first.does === 'find' || first.does === 'aggregate') && !first.writes.length) {
    cursor.opened ??= first;
    cursor.count += first.docs.length;
    cursor.isFull = first.truncated ||= cursor.count >= MOST && !first.isLast;
  }
  for (const part of parts) if (!mine.isMore || part.docs.length || part.error) tell(part, mine, flight, isAgain);
}

function tell(part: Told, { client, require, call, transaction, isInside }: Running, flight: Flight | null, isAgain: boolean): void {
  const { database, collection, does, writes, docs, shape, truncated, error } = part, db = databaseOf(client, require, database);
  const event: DocsEvent = { t: 'docs', ...originOf(call), at: tick(), db, tx: isInside ? idOf(transaction!) : null, database, collection, does, writes, docs, shape, truncated, error };
  if (!writes.length) return send(event);
  const moment = noteWrite(db, part, isInside ? transaction : null, flight);
  // The answer to a second try may tell the time of another write.
  const rows = error || isAgain ? null : findRows(db, part, moment);
  if (!rows) return send(event);
  sendLater(event, rows.then((found) => ({ ...event, writes: writes.map((write, i) => (found[i] === null ? write : { ...write, row: found[i]! })) })));
}

// ---- transactions

const ids = new WeakMap<object, string>();                   // by transaction
const ended = new WeakSet<object>();

function idOf(transaction: object): string {
  const id = ids.get(transaction) ?? randomUUID();
  ids.set(transaction, id);
  return id;
}

/** When the answer to a commit is lost, nobody knows how it went. The driver or the app asks again. */
function tellEnd({ transaction }: Running, isCommit: boolean, got: Buffer | null): void {
  if (!transaction || !ids.has(transaction) || ended.has(transaction)) return;
  const answer = new Map(got && fieldsOf(documentAt(got))), isDone = numberOf(answer.get('ok')) === 1;
  // The server has taken it back by itself, as it does after an error in the middle.
  const isLost = elementsOf(answer.get('errorLabels')).some((label) => textOf(label) === 'TransientTransactionError');
  if (isCommit && !isDone && !isLost) return;
  ended.add(transaction);
  send({ t: 'tx', tx: idOf(transaction), state: isCommit && isDone ? 'commit' : 'rollback', savepoint: null, at: tick() });
}

/** What the app gets when no answer has come. */
function failureOf(error: unknown): Failure | null {
  if (!error) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return { code: typeof code === 'string' || typeof code === 'number' ? String(code) : null, message: String(message) };
}
