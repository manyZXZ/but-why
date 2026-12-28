/** A document as it is written in a test: a plain object is a document, an array a list. `{ is, as }` and `{ omitted }` stay. */
export const doc = (value) => (Array.isArray(value) ? { list: value.map(doc) }
  : value && typeof value === 'object' && !('as' in value) && !('omitted' in value) ? { doc: Object.fromEntries(Object.entries(value).map(([name, one]) => [name, doc(one)])) } : value);
export const oid = (hex) => ({ is: 'ObjectId', as: hex });
export const NOTHING = { row: null, rowIsNew: null, filter: null, change: null, many: false, upsert: false, matched: null, changed: null, removed: null, returned: null };
