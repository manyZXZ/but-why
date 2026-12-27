import type { CellRead, CellWrite, Seen } from '../shared/protocol.js';
import type { Diagnosis } from './diagnose.js';
import type { Source } from './match.js';
import type { Now, RequestInfo } from './store.js';

export interface Card { source: Source; page: string; label: string | null; read: CellRead | null; writes: CellWrite[]; later: CellWrite[];   // writes: the one that wrote the value on screen and older ones; later: newer ones
  requests: Record<string, RequestInfo>; readRows: CellRead[]; now: Now | null; unseen: 'no' | 'maybe' | 'yes'; suspect: Seen | null;
  diagnoses: Diagnosis[]; truncated: boolean; forgotWrites: boolean; changedFiles: string[]; prompt: string }   // readRows: rows that were read, when no source could be picked; at most 20
export interface ActionCard { line: string; request: RequestInfo; diagnosis: Diagnosis | null; prompt: string }  // the last action, in the corner
