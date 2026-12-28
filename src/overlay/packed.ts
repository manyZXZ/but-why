/** The addresses at which SvelteKit and Nuxt answer with the data of a page that a link leads to. */
export const PACKED = /\/(?:__data|_payload)\.json$/;

/** A list in which every object holds the places of its values and not the values themselves: `[{ stock: 1 }, 5]`. */
function open(list: unknown[]): unknown {
  const known = new Map<unknown, unknown>();
  const at = (place: unknown): unknown => {
    if (typeof place !== 'number' || place < 0) return null;       // undefined, a hole, NaN or an infinite number
    if (known.has(place)) return known.get(place);
    const value = list[place];
    if (typeof value !== 'object' || value === null) return value;
    const [kind, ...rest] = Array.isArray(value) ? value : [];
    if (typeof kind === 'string') {                               // ["Date", "2026-12-28T…"], ["Set", 3, 4], or ["Ref", 7] for something of Vue around the value
      const inside = kind === 'Date' || kind === 'BigInt' ? rest[0] : ['Set', 'Map', 'null'].includes(kind) ? rest.map(at) : at(rest[0]);
      known.set(place, inside);
      return inside;
    }
    const opened: any = Array.isArray(value) ? [] : Object.create(null);
    known.set(place, opened);                                     // before what is in it: that may lead back here
    for (const [name, one] of Object.entries(value)) opened[name] = at(one);
    return opened;
  };
  return at(0);
}

/** What is in such an answer, as an ordinary one would have it. Undefined: it is something else. */
export function unpack(json: any): unknown {
  if (Array.isArray(json)) return open(json);
  return Array.isArray(json?.nodes) ? json.nodes.map((node: any) => (Array.isArray(node?.data) ? open(node.data) : null)) : undefined;
}
