import type { CellRead, CellWrite } from '../shared/protocol.js';
import type { Shown } from '../shared/value.js';
import type { Source } from './match.js';
import type { Now, RequestInfo } from './store.js';

export type Diagnosis =
  | { kind: 'not-saved'; request: RequestInfo; reason: 'error' | 'rejected' | 'zero-rows' }
  | { kind: 'stale'; now: Now | null; writer: CellWrite | null }
  | { kind: 'lost-update'; winner: CellWrite; readBefore: CellRead; overwritten: CellWrite };
export interface ValueCase { shown: Shown; source: Source; read: CellRead; writes: CellWrite[];      // writes: the confirmed writes of the cell
  writerReads: CellRead[]; pageReads: CellRead[]; now: Now | null; request(id: string): RequestInfo | undefined }   // writerReads: of this cell, by the request that wrote last; pageReads: by the page's requests
