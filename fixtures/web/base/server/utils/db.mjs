// What the four examples ask the database. DRIVER names the library that does it: each has a file with the same functions, beside this one
// because Nuxt only finds server code in `server/`.
const drivers = {
  pg: () => import('./with-pg.mjs'),
  postgres: () => import('./with-postgres.mjs'),
  'better-sqlite3': () => import('./with-better-sqlite3.mjs'),
  mysql2: () => import('./with-mysql2.mjs'),
};
const { default: shop } = await drivers[process.env.DRIVER ?? 'pg']();

export const { me, buy, daily, products, take, failing } = shop;
