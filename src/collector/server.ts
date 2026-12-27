import type { Cell } from '../shared/protocol.js';
import type { History, Now } from './store.js';

export interface Collector { url: string; token: string; store: History; readNow(cell: Cell): Promise<Now>;
  root(run: string): string | null;                          // the project root of that command
  onWatching(run: string, listener: (event: { name: string; known: boolean }) => void): void; close(): Promise<void> }
