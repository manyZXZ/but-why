import path from 'node:path';
import type { Lang } from '../shared/text.js';
import type { History } from './store.js';

/** What an AI gets that asks by itself: the text for the AI without its last line, which gives it a task. `at`: when the user clicked. */
export interface Evidence { at: number; text: string }
export interface AiQuestion { about: 'value' | 'action'; folder: string; count: number; lang: Lang }
/** elsewhere: nothing was found and no app of that folder runs, but one of each of these does. */
export interface AiAnswer { found: Evidence[]; elsewhere: string[] }

/** projects: the folders of the commands that the page and its requests belong to. */
interface Opened extends Evidence { id: string; projects: string[] }

const MOST_OPENED = 20;
const openedIn = new WeakMap<History, Opened[]>();           // the newest first

const withoutTask = (prompt: string): string => prompt.slice(0, prompt.lastIndexOf('\n'));
export const evidenceOf = (prompt: string, at: number): Evidence => ({ at, text: withoutTask(prompt) });

/** Keeps the text of a card. `id`: the place that was clicked. Whoever picks a cell from its list gets another card for the same place, and only that one counts. */
export function keepCard(store: History, id: string, prompt: string, projects: string[], at = Date.now()): void {
  const others = (openedIn.get(store) ?? []).filter((one) => one.id !== id);
  openedIn.set(store, [{ id, projects, ...evidenceOf(prompt, at) }, ...others].slice(0, MOST_OPENED));
}

export const lastCards = (store: History, folder: string, count: number): Evidence[] =>
  (openedIn.get(store) ?? []).filter(({ projects }) => isAmong(projects, folder)).slice(0, count).map(({ at, text }) => ({ at, text }));

const isIn = (inner: string, outer: string): boolean => {
  const way = path.relative(outer, inner);
  return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
};
/** Whether this folder is one of the projects, stands in one or holds one. */
export const isAmong = (projects: string[], folder: string): boolean => projects.some((project) => isIn(folder, project) || isIn(project, folder));
