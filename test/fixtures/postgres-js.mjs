// The version of postgres.js that a test asks for: "postgres", "postgres-3", or "postgres-3 by require".
import { createRequire } from 'node:module';

const [name, how] = (process.env.LIBRARY ?? 'postgres').split(' ');
export const isOld = name === 'postgres-3';
export default how ? createRequire(import.meta.url)(name) : (await import(name)).default;
