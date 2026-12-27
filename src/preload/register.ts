import type { ButWhyGlobal } from '../shared/protocol.js';
import { born, run } from './drizzle.js';
import { quietly } from './guard.js';
import { watchHttp } from './http.js';
import { installLoader } from './loader.js';
import { watchClient, watchPool } from './pg.js';
import { prismaBorn, watchPrisma } from './prisma.js';
import { hot, keepSource } from './site.js';

declare global {
  var __BUT_WHY__: ButWhyGlobal | undefined;
}

if (process.env.BUT_WHY_URL && process.env.NODE_ENV !== 'production') quietly(() => {
  globalThis.__BUT_WHY__ = { pgClient: watchClient, pgPool: watchPool, born, run, prismaBorn, prisma: watchPrisma, hot };
  watchHttp();
  installLoader({ loaded: () => {}, source: (file, source) => quietly(() => keepSource(file, source)) });
});
