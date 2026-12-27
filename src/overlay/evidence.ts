import type { Shown } from '../shared/value.js';
import type { PageRequest } from './net.js';

/** Where the value in this text came from, as far as React and the answers of the page's requests tell. */
export function evidenceFor(_node: Text, _text: string, _locales: string[], _requests: PageRequest[]): Omit<Shown, 'text' | 'locales'> {
  return { evidence: [], rowHints: [], rival: false, literal: false, cut: false };
}

/** What stands next to this text on the page: its label. */
export function labelFor(_node: Text): string | null {
  return null;
}
