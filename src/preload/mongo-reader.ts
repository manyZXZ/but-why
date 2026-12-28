import { once } from 'node:events';
import net, { type Socket } from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import { stepsOf, type DocValue } from '../shared/docs.js';
import type { Catalog, Cell } from '../shared/protocol.js';
import { systemTexts } from '../shared/text.js';
import { documentAt, bufferOf, valueOf, type Raw } from './bson.js';
import { quietly } from './guard.js';
import { outside } from './link.js';
import type { Told } from './mongo-events.js';
import { canAsk, questionFor, type Index, type Moment, type Question } from './mongo-rows.js';
import { addReader, noWay, overOneLine, refreshCatalog, type Ask, type Line, type Questions } from './reader.js';

// ---- What this file uses of the driver.
interface HostAddress { host?: string; port?: number; socketPath?: string; toString(): string }
interface Options { hosts?: HostAddress[]; srvHost?: string; credentials?: { username?: string; mechanism?: string }; hostAddress: HostAddress; autoEncrypter?: object; autoEncryption?: object;
  proxyHost?: string; lookup?: net.LookupFunction; family?: number; autoSelectFamily?: boolean; localAddress?: string; directConnection?: boolean; metadata?: unknown; extendedMetadata?: unknown }
interface ServerDescription { type: string; address: string; setName: string | null; hosts: string[]; maxWireVersion: number; topologyVersion: { processId?: { toHexString(): string } } | null }
interface Server { description: ServerDescription; pool: { options: Options } }
export interface Client { options: Options; s: { authProviders?: object }; topology?: { s: { servers: Map<string, Server> } } }
interface Connection { closed: boolean; command(ns: object, command: object, options: object): Promise<object>; destroy(): void }
interface Bson { serialize(value: object): Uint8Array; deserialize(bytes: Uint8Array, options: object): Record<string, unknown>;
  EJSON: { stringify(value: unknown, options: object): string; parse(text: string, options: object): object } }
interface Driver { bson: Bson; connect(options: object): Promise<Connection>; ns(name: string): object }

const LIMIT = 2_000;                                         // ms that an event waits for its row, and all events behind it. A new connection to a server far away takes about eight round trips
const MOST_WAITING = 50;                                     // questions at once. The app writes faster than the tool can ask
const MOST_EACH = 20;                                        // for one command
const INDEXES = 30_000;                                      // ms until the indexes of a collection are asked for again
const YOUNG = 1_000;                                         // the same when none of them helps
const KEEP = 500;
const LONGEST = 500;                                         // ms that the server may look for a row
const REST = 1_000, LONGEST_REST = 60_000;                   // ms without a question after one that failed. Twice as long each time: a connection that nobody gets costs the app its events in time

/** `require`: of a file in `lib/operations` of the app's own copy. All of these are loaded, the operation that runs has used them. */
const driverOf = (require: NodeJS.Require): Driver => {
  const { BSON, ...own } = require('../bson') as Bson & { BSON?: Bson };
  return { bson: BSON ?? own as Bson, connect: (require('../cmap/connect') as Pick<Driver, 'connect'>).connect, ns: (require('../utils') as Pick<Driver, 'ns'>).ns };
};

/** What is kept of a client is only what leads to its server: an app that forgets a client must get its connections back. */
interface Way { options: Options; driver: Driver; identity: string; description: ServerDescription }

const names = new WeakMap<object, string>();                 // by client

/** Where a client goes, without its password. */
function nameOf(client: Client): string {
  let name = names.get(client);
  if (name === undefined) {
    const { hosts = [], srvHost, credentials, proxyHost } = client.options;
    name = `mongodb://${credentials?.username ? `${credentials.username}@` : ''}${srvHost ?? hosts.join(',')}${proxyHost ? ` through ${proxyHost}` : ''}`;
    names.set(client, name);
  }
  return name;
}

/** The name of a database for the collector. */
export const nameOfDatabase = (client: Client, database: string): string => `${nameOf(client)}/${database}`;

/** The server that takes writes. One that only gives copies can lag behind what the app wrote. */
const WRITABLE = new Set(['RSPrimary', 'Standalone', 'Mongos', 'LoadBalancer']);
const writableOf = ({ topology }: Client): Server | undefined => Array.from(topology?.s.servers.values() ?? []).find(({ description }) => WRITABLE.has(description.type));

/** The same for every client that reaches this server. It has an id of its own until it stops; an older one is known by its address. */
function identityOf({ topologyVersion, type, setName, hosts, address }: ServerDescription, database: string): string {
  const id = type === 'Mongos' ? undefined : topologyVersion?.processId?.toHexString();
  return `mongodb:${id ?? `${type}:${setName ?? ''}:${hosts.length ? [...hosts].sort().join(',') : address}`}:${database}`;
}

const databases = new Map<string, Mongo>();                  // by name

/** The name of this database for the collector. The first time, the tool also learns how to ask it. */
export function databaseOf(client: Client, require: NodeJS.Require, database: string): string {
  const db = nameOfDatabase(client, database), server = writableOf(client), known = databases.get(db);
  if (!server || known?.way.description === server.description) return db;
  const { description, pool } = server, identity = identityOf(description, database);
  if (known?.way.identity === identity) {
    known.way.description = description;
    return db;
  }
  const { metadata, extendedMetadata } = client.options;
  const options = { ...pool.options, authProviders: client.s.authProviders, metadata: ourName(metadata), extendedMetadata: ourName(extendedMetadata) };
  const way: Way = { options, driver: known?.way.driver ?? driverOf(require), identity, description };
  if (known) {
    known.way = way;
    void refreshCatalog(db).catch(() => {});                 // another server has its place now
    return db;
  }
  const mongo = new Mongo(database, way);
  databases.set(db, mongo);
  addReader(db, mongo.ask, mongo);
  return db;
}

/** So that the owner of the database sees whose connection it is. */
const ourName = (metadata: unknown): unknown => metadata && Promise.resolve(metadata).then((all: object) => ({ ...all, application: { name: 'but-why' } }));

/** Connections of the tool's own that would do harm, or lead nowhere. */
function reasonAgainst({ autoEncrypter, autoEncryption, proxyHost, credentials }: Options): string | null {
  if (autoEncrypter || autoEncryption) return systemTexts().tool.encrypted;
  if (proxyHost) return systemTexts().tool.proxied;
  return credentials?.mechanism === 'MONGODB-OIDC' ? systemTexts().tool.tokens : null;
}

/** The driver's own connection without its pool and its monitors. The socket is ours, so that it never keeps a finished app alive. */
function openLine(way: Way): Line {
  const { options, driver } = way, { hostAddress: { host, port, socketPath }, lookup, family, autoSelectFamily, localAddress } = options;
  let socket: Socket | undefined, connection: Connection | undefined, isClosed = false;
  const open = async (): Promise<void> => {
    const own = socketPath ? net.connect({ path: socketPath }) : net.connect({ host: host ?? 'localhost', port: port ?? 27017, ...(lookup && { lookup }), ...(family && { family }),
      ...(autoSelectFamily !== undefined && { autoSelectFamily }), ...(localAddress && { localAddress }) });
    socket = own.unref();
    await once(own, 'connect');
    own.unref();                                             // Node tries each address of a name with a new handle
    connection = await driver.connect({ ...options, existingSocket: own, id: 'but-why', generation: 0, cancellationToken: undefined, mongoLogger: undefined, monitorCommands: false,
      compressors: undefined, connectionType: undefined, socketTimeoutMS: 0 });
    if (isClosed) connection.destroy();
  };
  return {
    ready: open(),
    ask: async (command, [database]) => {
      const { bson, ns } = driver, values = { promoteValues: false, promoteLongs: false, promoteBuffers: false };
      const reply = await connection!.command(ns(`${String(database)}.$cmd`), bson.EJSON.parse(command, { relaxed: false }), { ...values, directConnection: options.directConnection })
        .catch((error: Error & { code?: unknown }) => { throw Object.assign(new Error(error.message), { code: error.code === undefined ? undefined : String(error.code) }); });
      return [[JSON.stringify(valueOf(documentAt(bufferOf(bson.serialize(reply))), { values: 200_000, characters: 2 ** 24 }))]];
    },
    isOpen: () => !isClosed && !connection?.closed && !socket?.destroyed,
    close: async () => {
      isClosed = true;
      connection?.destroy();
      socket?.destroy();
    },
  };
}

type Document = Record<string, DocValue>;
const inDoc = (value: DocValue | undefined): Document => (value && typeof value === 'object' && 'doc' in value ? value.doc : {});
const inList = (value: DocValue | undefined): DocValue[] => (value && typeof value === 'object' && 'list' in value ? value.list : []);

/** A value as the text that stands for it in a key and in the panel. */
function textIn(value: DocValue): string | null {
  if (value === null) return null;
  if (typeof value !== 'object') return String(value);
  if ('is' in value) return value.as;
  throw new Error('omitted' in value ? 'This value is too long or of a kind that is not shown' : 'This is not one value');
}

/** Every value that is written like this, as extended JSON. */
function idsLike(text: string): object[] {
  const ids: object[] = [];
  if (/^[\da-f]{24}$/.test(text)) ids.push({ $oid: text });
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(text)) ids.push({ $uuid: text });
  if (/^-?\d{1,19}$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text)) ids.push({ $numberLong: text });
  if (text && Number.isFinite(Number(text)) && String(Number(text)) === text) ids.push({ $numberDouble: text });
  if (/^-?\d[\d.]*(?:E[+-]\d+)?$/.test(text)) ids.push({ $numberDecimal: text });
  const date = new Date(text);
  if (/^[+-]?\d{4,6}-\d\d-\d\dT[\d:.]+Z$/.test(text) && !Number.isNaN(date.getTime())) ids.push({ $date: { $numberLong: String(date.getTime()) } });
  return ids;
}

/** What the tool asks a MongoDB, and what it knows of its collections. */
class Mongo implements Questions {
  readonly ask: Ask;
  private readonly indexes = new Map<string, { at: number; list: Promise<Index[]> }>();
  private waiting = 0;
  private turn: Promise<unknown> = Promise.resolve();        // when all that wait have their answer
  private took = 0;                                          // ms that the server needed for the last one
  private failures = 0;                                      // since the last answer
  private restsUntil = 0;

  constructor(private readonly database: string, public way: Way) {
    const over = overOneLine(() => openLine(this.way));
    this.ask = (sql, params, keep) => {
      const reason = reasonAgainst(this.way.options);
      return reason ? Promise.reject(noWay(reason)) : over(sql, params, keep);
    };
  }

  /** Without a question: the app's own connection has told all of it. */
  async catalog(): Promise<Omit<Catalog, 'db'>> {
    return { dialect: 'mongodb', identity: this.way.identity, name: this.database, searchPath: [], columns: [], timeZone: null };
  }

  private async run(ask: Ask, command: object): Promise<Document> {
    const [[answer] = []] = await ask(JSON.stringify(command), [this.database], KEEP);
    return inDoc(JSON.parse(String(answer)));
  }

  private async find(ask: Ask, command: object): Promise<Document[]> {
    const { cursor } = await this.run(ask, { ...command, singleBatch: true });
    return inList(inDoc(cursor).firstBatch).map(inDoc);
  }

  async cell(ask: Ask, { table, key, column }: Cell): Promise<string | null | undefined> {
    const steps = stepsOf(column), [first] = steps, id = key?._id;
    if (id === undefined || typeof first !== 'string') throw new Error('The row of this cell is not known');
    const like = [id, ...(id === 'true' || id === 'false' ? [id === 'true'] : []), ...idsLike(id)];
    const found = await this.find(ask, { find: table, filter: { _id: { $in: like } }, limit: 2, maxTimeMS: 1_000, ...(!/^\$/.test(first) && { projection: { [first]: 1 } }) });
    if (found.length > 1) throw new Error('More than one row has this key');
    if (!found[0]) return undefined;
    let value: DocValue | undefined = { doc: found[0] };
    for (const step of steps) {
      if (value === null || value === undefined) return null;
      if (typeof step === 'string') value = inDoc(isOne(value) ? undefined : value)[step];
      else if ('at' in step) value = inList(value)[step.at];
      else {
        const same: DocValue[] = inList(value).filter((element) => textOrNull(inDoc(element)._id) === step.id);
        if (same.length > 1) throw new Error('More than one element has this key');
        [value] = same;
      }
    }
    return value === undefined ? null : textIn(value);
  }

  private indexesOf(collection: string, age: number): Promise<Index[]> {
    const known = this.indexes.get(collection), now = performance.now();
    if (known && now - known.at < age) return known.list;
    const list = this.run(this.ask, { listIndexes: collection }).then(({ cursor }) => inList(inDoc(cursor).firstBatch).map(inDoc).flatMap(indexOf));
    this.indexes.set(collection, { at: now, list });
    list.catch(() => this.indexes.delete(collection));
    return list;
  }

  /** The `_id` of each document that a write has touched and that nobody has named. Null: no question can tell it. */
  rows(part: Told, moment: Moment): Promise<(DocValue | null)[]> | null {
    const now = performance.now(), none = part.writes.map(() => null);
    // Where the answer would come too late, nothing has to wait for it.
    if (now < this.restsUntil || this.waiting >= MOST_WAITING || this.waiting * this.took > LIMIT / 2 || !canAsk(part) || reasonAgainst(this.way.options)) return null;
    this.waiting++;
    const work = this.turn.then(() => {
      const begun = performance.now();
      return begun > now + LIMIT || begun < this.restsUntil ? none : this.inTurn(this.askRows(part, moment), begun).catch(() => none);
    });
    this.turn = work;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<null[]>((resolve) => { timer = setTimeout(() => resolve(none), LIMIT).unref(); });
    void work.finally(() => { this.waiting--; });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
  }

  /** Notes how long the answer takes, and whether there is one. */
  private async inTurn<T>(answer: Promise<T>, begun: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LIMIT).unref(); });
    try {
      const found = await Promise.race([answer, limit]);
      this.failures = 0;
      return found;
    } catch (error) {
      this.restsUntil = performance.now() + Math.min(LONGEST_REST, REST * 2 ** this.failures++);
      throw error;
    } finally {
      clearTimeout(timer);
      this.took = performance.now() - begun;
    }
  }

  private async askRows(part: Told, moment: Moment): Promise<(DocValue | null)[]> {
    const { bson } = this.way.driver, canLookBack = this.way.description.maxWireVersion >= 13;
    const questionsWith = async (age: number): Promise<(Question | null)[]> => {
      const indexes = await this.indexesOf(part.collection, age);
      return part.writes.map((_write, i) => questionFor(part, i, moment, indexes, canLookBack));
    };
    let questions = await questionsWith(INDEXES);
    // An app that starts makes its indexes while it already writes.
    if (!questions.some((question) => question)) questions = await questionsWith(YOUNG);
    let asked = 0;
    return Promise.all(questions.map(async (question) => {
      if (!question || ++asked > MOST_EACH) return null;
      const found = await this.find(this.ask, { find: part.collection, filter: filterOf(question, bson), projection: { _id: 1 }, hint: JSON.parse(question.index.key), limit: 2, maxTimeMS: LONGEST,
        ...(question.at && { readConcern: { level: 'snapshot', atClusterTime: timeOf(question.at, question.isBefore) } }) });
      return found.length === 1 && (!question.mustBeQuiet || moment.isQuiet(question.index.fields)) ? found[0]!._id ?? null : null;
    }));
  }
}

const isOne = (value: DocValue): boolean => typeof value !== 'object' || value === null || 'is' in value;
function textOrNull(value: DocValue | undefined): string | null {
  return value !== undefined && isOne(value) ? textIn(value) : null;
}

/** An index that leads to all documents with these values, and compares them byte by byte. */
function indexOf({ key, unique, partialFilterExpression, sparse, collation, hidden }: Document): Index[] {
  const fields = Object.entries(inDoc(key));
  if (partialFilterExpression || sparse || collation || hidden || !fields.length || fields.some(([name, way]) => (way !== 1 && way !== -1) || name.includes('$'))) return [];
  return [{ fields: fields.map(([name]) => name), key: JSON.stringify(Object.fromEntries(fields)), isUnique: Boolean(unique) }];
}

const EXACTLY = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true };

/** As extended JSON, in which every number keeps its type. */
function filterOf({ whole, fields }: Question, { EJSON, deserialize }: Bson): object {
  const plain = (bytes: Uint8Array): Record<string, unknown> => JSON.parse(EJSON.stringify(deserialize(bytes, EXACTLY), { relaxed: false }));
  if (whole) return plain(whole.bytes.subarray(whole.at, whole.end));
  return Object.fromEntries(fields.map(([name, { bytes, type, at, end }]) => {
    const alone = Buffer.concat([Buffer.from([0, 0, 0, 0, type, 118, 0]), bytes.subarray(at, end), Buffer.from([0])]);
    alone.writeInt32LE(alone.length);
    return [name, { $eq: plain(alone).v }];
  }));
}

/** A moment in the clock of the server: seconds, and a number within the second. */
function timeOf({ bytes, at }: Raw, isBefore: boolean): object {
  const [i, t] = [bytes.readUInt32LE(at), bytes.readUInt32LE(at + 4)];
  return { $timestamp: !isBefore ? { t, i } : i > 1 ? { t, i: i - 1 } : { t: t - 1, i: 0xffffffff } };
}

/** As `rows` of this database. The questions belong to no request of the app. */
export const findRows = (db: string, part: Told, moment: Moment): Promise<(DocValue | null)[]> | null =>
  outside(() => quietly(() => databases.get(db)?.rows(part, moment))) ?? null;
