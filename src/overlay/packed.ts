/** The addresses at which SvelteKit and Nuxt answer with the data of a page that a link leads to. */
export const PACKED = /(?:(?:\/|\.html)__data|\/_payload)\.json$/;

const SPARSE = -7, ZERO = -6, UNDEFINED = -1;
/** These hold a text and no place, or nothing that a page shows. */
const TEXTS = /^(?:Date|BigInt|URL|URLSearchParams|Temporal\.\w+)$/, NOTHING = /^(?:Object|RegExp|Promise|ArrayBuffer)$/;

/** `["a", 3, "b", 4]` */
const pairsOf = (list: unknown[]): [unknown, unknown][] => Array.from({ length: list.length >> 1 }, (_, i) => [list[2 * i], list[2 * i + 1]]);

/** A list in which every object holds the places of its values and not the values themselves: `[{ stock: 1 }, 5]`. Throws if a place is none. */
function open(list: unknown[]): unknown {
  const known = new Map<unknown, unknown>();
  const at = (place: unknown): unknown => {
    if (place === UNDEFINED) return undefined;
    if (place === ZERO) return 0;
    if (typeof place === 'number' && place < 0) return null;       // a hole, NaN or an infinite number
    if (!Number.isInteger(place) || (place as number) >= list.length) throw new Error('Not a place in this list');
    if (known.has(place)) return known.get(place);
    const value = list[place as number];
    if (typeof value !== 'object' || value === null) return value;
    const [kind, ...rest] = Array.isArray(value) ? value : [];
    if (typeof kind === 'string' && kind !== 'null') {             // ["Date", "2026-12-28T…"], ["Set", 3, 4], or ["Ref", 7] for something of Vue around the value
      const inside = TEXTS.test(kind) && typeof rest[0] === 'string' ? rest[0] : NOTHING.test(kind) || typeof (rest[0] ?? 0) !== 'number' ? null : kind === 'Set' || kind === 'Map' ? rest.map(at) : at(rest[0]);
      known.set(place, inside);
      return inside;
    }
    const isList = Array.isArray(value) && kind !== 'null', opened: any = isList ? [] : Object.create(null);
    known.set(place, opened);                                     // before what is in it: that may lead back here
    for (const [name, one] of kind === 'null' ? pairsOf(rest) : isList && kind === SPARSE ? pairsOf(rest.slice(1)) : Object.entries(value)) {
      if (isList && !Number.isInteger(Number(name))) throw new Error('Not a place in an array');
      const inside = at(one);
      if (inside !== undefined || isList) opened[name as string] = inside ?? null;
    }
    return opened;
  };
  return at(0);
}

/** What is in such an answer, as an ordinary one would have it. Undefined: it cannot be read. */
export function unpack(json: any): unknown {
  try {
    if (Array.isArray(json)) return open(json);
    if (json?.type !== 'data' || !Array.isArray(json.nodes)) return json;          // leads to another page, or says what went wrong
    // By their number and not in an array: that would make every record a row of a list.
    return Object.fromEntries(json.nodes.flatMap((node: any, i: number) => (Array.isArray(node?.data) ? [[`node ${i}`, open(node.data)]] : [])));
  } catch {
    return undefined;
  }
}
