// An app with a loader of its own: it changes one module, and starts.
import { register } from 'node:module';

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  return url.endsWith('/not-there.mjs') ? { format: 'module', source: 'export default 42', shortCircuit: true } : next(url, context);
}
export async function resolve(name, context, next) {
  return name === 'not-there' ? { url: 'file:///C:/not-there.mjs', shortCircuit: true } : next(name, context);
}`)}`);
const { default: answer } = await import('not-there');
const { default: pg } = await import('pg');
process.stdout.write(JSON.stringify([answer, typeof pg.Pool]));
