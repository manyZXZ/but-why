import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { AiAnswer, AiQuestion } from '../collector/evidence.js';
import { agoText } from '../shared/sentences.js';
import { systemLang, texts, type Lang } from '../shared/text.js';
import { askShared, ownVersion } from './shared-collector.js';

// The Model Context Protocol over stdin and stdout, as far as two tools that only read need it: one message in JSON per line.
// Until 2025-11-25 a client opens with `initialize`. Since 2026-07-28 there is no opening, and every request names its version.
const NEW = '2026-07-28', OLD = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ABOUT_CLIENT = 'io.modelcontextprotocol/';
const HOUR = 3_600_000;
const MOST = 5;

type Fields = Record<string, unknown>;
interface Question { id: string | number; method: string; params: Fields }

/** An answer that is an error of the protocol and not of a tool. */
class Refusal extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

const fieldsOf = (value: unknown): Fields => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {});
const isId = (id: unknown): id is Question['id'] => typeof id === 'string' || typeof id === 'number';

function toolsIn(lang: Lang): object[] {
  const t = texts[lang].ai, folder = { type: 'string', description: t.folder };
  const tool = (name: string, title: string, description: string, properties: object): object => ({ name, title, description: `${description} ${t.care}`,
    inputSchema: { type: 'object', properties, additionalProperties: false },
    annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
  return [tool('clicked_value', t.valueTitle, t.value, { count: { type: 'integer', minimum: 1, maximum: MOST, default: 1, description: t.count }, folder }),
    tool('last_action', t.actionTitle, t.action, { folder })];
}

/** What a tool says. `home`: the folder that is meant when the AI names none. */
async function answerOf(about: AiQuestion['about'], home: string, { count = 1, folder = home }: Fields, lang: Lang): Promise<{ text: string; isError?: true }> {
  const t = texts[lang].ai;
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MOST) return { text: t.badCount, isError: true };
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return { text: t.badFolder, isError: true };
  try {
    const answer = await askShared('/ai', { about, folder, count: count as number, lang } satisfies AiQuestion) as AiAnswer | null;
    if (!answer) return { text: t.noApp(ownVersion()) };
    if (answer.elsewhere.length) return { text: t.elsewhere(folder, answer.elsewhere.join(', ')) };
    if (!answer.found.length) return { text: about === 'value' ? t.noClick : t.noAction };
    const head = about === 'value' ? t.clicked : t.acted, now = Date.now();
    return { text: answer.found.map(({ at, text }) => `${head(agoText(at, now, texts[lang].card))}\n${text}`).join('\n\n') };
  } catch (error) {
    return { text: t.failed((error as Error).message), isError: true };
  }
}

/** Answers an AI until `input` ends. Nothing but answers may go to `output`. */
export async function serveAi(input: Readable, output: Writable, env: NodeJS.ProcessEnv): Promise<void> {
  const lang = systemLang(env), t = texts[lang].ai, home = path.resolve(env.CLAUDE_PROJECT_DIR || process.cwd());
  const about = { name: 'but-why', title: 'But Why', version: ownVersion() }, capabilities = { tools: {} }, instructions = `${t.about} ${t.care}`;
  const open = new Map<Question['id'], { cancelled: boolean }>();
  let isOld = false;                                         // the client has opened with `initialize`
  findTempFolder(env);

  const resultOf = async ({ method, params }: Question): Promise<object> => {
    const meta = fieldsOf(params._meta), version = meta[`${ABOUT_CLIENT}protocolVersion`];
    if (method === 'initialize') {
      isOld = true;
      const wanted = String(params.protocolVersion);
      return { protocolVersion: OLD.includes(wanted) ? wanted : OLD[0], capabilities, serverInfo: about, instructions };
    }
    if (method === 'ping') return {};
    if (version === undefined ? !isOld : typeof fieldsOf(meta)[`${ABOUT_CLIENT}clientCapabilities`] !== 'object') throw new Refusal(-32602, `Missing ${ABOUT_CLIENT}${version === undefined ? 'protocolVersion' : 'clientCapabilities'} in _meta`);
    if (version !== undefined && version !== NEW) throw new Refusal(-32022, 'Unsupported protocol version', { supported: [NEW], requested: version });

    const whole = (result: object, lasts = false): object => (version === undefined ? result : { resultType: 'complete', ...result, ...(lasts && { ttlMs: HOUR, cacheScope: 'private' }) });
    if (method === 'server/discover') return whole({ supportedVersions: [NEW], capabilities, instructions, _meta: { [`${ABOUT_CLIENT}serverInfo`]: about } }, true);
    if (method === 'tools/list') return whole({ tools: toolsIn(lang) }, true);
    if (method !== 'tools/call') throw new Refusal(-32601, `Method not found: ${method}`);
    if (params.name !== 'clicked_value' && params.name !== 'last_action') throw new Refusal(-32602, `Unknown tool: ${String(params.name)}`);
    const { text, isError } = await answerOf(params.name === 'clicked_value' ? 'value' : 'action', home, fieldsOf(params.arguments), lang);
    return whole({ content: [{ type: 'text', text }], ...(isError && { isError }) });
  };

  /** Null: this message gets no answer. */
  const answerTo = async (message: unknown): Promise<object | null> => {
    const { id, method, params } = fieldsOf(message);
    if (typeof method !== 'string') return 'result' in fieldsOf(message) || 'error' in fieldsOf(message) ? null : failure(isId(id) ? id : null, new Refusal(-32600, 'Invalid Request'));
    if (!isId(id)) {
      const its = open.get(fieldsOf(params).requestId as Question['id']);
      if (method === 'notifications/cancelled' && its) its.cancelled = true;
      return null;
    }
    const its = { cancelled: false };
    open.set(id, its);
    try {
      const result = await resultOf({ id, method, params: fieldsOf(params) });
      return its.cancelled ? null : { jsonrpc: '2.0', id, result };
    } catch (error) {
      return its.cancelled ? null : failure(id, error);
    } finally {
      open.delete(id);
    }
  };

  const hear = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return say(failure(null, new Refusal(-32700, 'Parse error')));
    }
    // 2025-03-26 lets a client send several messages at once.
    const answers = (await Promise.all((Array.isArray(message) ? message : [message]).map(answerTo))).filter((answer) => answer !== null);
    if (answers.length) say(Array.isArray(message) ? answers : answers[0]!);
  };
  const say = (answer: object): void => { output.write(`${JSON.stringify(answer)}\n`); };

  const hearing = new Set<Promise<void>>();
  output.on('error', () => {});                              // the client is gone, and `input` ends too
  let rest = '';
  for await (const part of input.setEncoding('utf8')) {
    const lines = (rest + part).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const heard = hear(line).finally(() => hearing.delete(heard));
      hearing.add(heard);
    }
  }
  await Promise.all(hearing);
  await new Promise<void>((resolve) => { output.write('', () => resolve()); });
}

const failure = (id: Question['id'] | null, error: unknown): object => {
  const { code = -32603, message, data } = error as Partial<Refusal> & Error;
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined && { data }) } };
};

/** Many clients hand on only a few variables. Without TMPDIR a Mac looks in /tmp, and the app's command has left its address elsewhere. */
function findTempFolder(env: NodeJS.ProcessEnv): void {
  if (process.platform !== 'darwin' || env.TMPDIR) return;
  try {
    process.env.TMPDIR = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  } catch {}                                                 // then /tmp it is
}
