import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/prisma/index.js';
import runtime from './generated/prisma/runtime/client.js';

export { Prisma };
export const { makeTypedQueryFactory: typed } = runtime;

const { DATABASE_URL: connectionString, ADAPTER_SCHEMA: schema, ADAPTER_NAME: name } = process.env;
const pg = new PrismaPg({ connectionString }, schema ? { schema } : undefined);
// With a name: an adapter that only offers what Prisma asks for.
const adapter = name ? { provider: 'postgres', adapterName: name, connect: () => pg.connect() } : pg;
export const open = (options = {}) => new PrismaClient({ adapter, ...options });
/** Classes of the app: one has its own way to the settings, the other two go to `really`, whatever their settings say. */
class Numbered extends PrismaPg {
  constructor(n) { super({ connectionString: process.env.ADDRESSES.split(' ')[n] }); }
}
class Elsewhere extends PrismaPg {
  constructor(settings, really) { super(settings); this.really = really; }
  connect() { return new PrismaPg({ connectionString: this.really }).connect(); }
}
class StillElsewhere extends Elsewhere {}
const adapterOf = ({ really, numbered, ...settings }) => (numbered ? new Numbered(numbered) : really ? new StillElsewhere(settings, really) : new PrismaPg(settings));
export const openAt = (connectionString, { Client = PrismaClient, ...settings } = {}) => new Client({ adapter: adapterOf({ connectionString, ...settings }) });

const shared = {};
const partsOf = (url) => {
  const { hostname: host, port, username: user, password, pathname } = new URL(url);
  return { host, port, user, password, database: pathname.slice(1) };
};
/** Clients that look up their address when they need it. `point` changes it for all of them. */
export const ways = {
  settings: { point: (url) => { Object.assign(shared, partsOf(url)); }, make: () => new PrismaClient({ adapter: new PrismaPg(shared) }) },
  variables: { point(url) { for (const [name, value] of Object.entries(partsOf(url))) process.env[`PG${name.toUpperCase()}`] = value; },
    make: () => new PrismaClient({ adapter: new PrismaPg({}) }) },
};
