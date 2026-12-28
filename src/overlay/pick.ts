import { isShortened, unitNames } from '../shared/value.js';

/** A part of a text on the page that can be a value: all of it, or a number or a date in it. */
export interface Piece { node: Text; start: number; end: number; text: string }
export interface Area { left: number; top: number; right: number; bottom: number }
/** Where the page cuts off what is inside an element, remembered while nothing moves. */
export type Clips = Map<Element, Area>;

const notShown = 'script, style, noscript, template, textarea, select, title, but-why';
const patterns = new Map<string, RegExp>();

/** Finds dates and numbers in a longer text. A time without a date is found too, as `time`: it is not a value. */
function valuePattern(locales: string[]): RegExp {
  const known = patterns.get(locales.join());
  if (known) return known;
  const months = new Set<string>();
  for (const locale of new Set([...locales, 'en-US'])) for (const month of ['long', 'short'] as const) {
    const format = new Intl.DateTimeFormat(locale, { day: 'numeric', month });
    for (let index = 0; index < 12; index++) for (const part of format.formatToParts(new Date(2026, index, 15))) {
      if (part.type === 'month' && /\p{L}/u.test(part.value)) months.add(part.value.replace(/\.$/, ''));
    }
  }
  const oneOf = (names: Iterable<string>): string => Array.from(names).sort((a, b) => b.length - a.length).map((name) => name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/\\\.$/, '\\.?')).join('|');
  const time = '\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s?[ap]\\.?m\\b\\.?)?';
  const day = [
    '\\d{4}-\\d{2}-\\d{2}T[\\d:.]+(?:Z|[+-]\\d{2}:?\\d{2})?',
    '\\d{1,4}(?<between>[./-])\\d{1,2}\\k<between>\\d{1,4}',
    `(?:\\d{1,2}\\.?\\s(?:de\\s)?)?(?:${oneOf(months)})(?!\\p{L})\\.?(?:\\s\\d{1,2}(?![\\d:]))?(?:,?\\s(?:de\\s)?\\d{4}(?!\\d))?`,
  ].join('|');
  const between = '[.,\'’\\u00a0\\u202f\\u2009]\\d';
  // The last part keeps 57.3m from being read as 57.
  const number = `[-−+]?(?:\\p{Sc}\\s?)?\\d+(?:${between}+)*(?:(?<unit>\\s?(?:${oneOf(unitNames(locales))})(?![\\p{L}\\p{N}_])(?:\\s?\\p{Sc})?)|(?:\\s?[%\\p{Sc}])?(?!\\p{L}(?!L\\b|[A-Z]{2}\\b)|[\\d_]|${between}))`;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_][-.,]?)(?:(?:${day})(?:,?\\s(?:at\\s|saat\\s)?${time})?|(?<time>${time})|${number})`, 'giu');
  patterns.set(locales.join(), pattern);
  return pattern;
}

/** The whole text first, then the numbers and dates in it, unless the text is one value already: then only that, without the sign in "/5" or "#12". */
export function piecesOf(node: Text, locales: string[]): Piece[] {
  const start = node.data.search(/\S/);
  const text = node.data.trim();
  if (start < 0 || text.length > 2000) return [];
  const whole = { node, start, end: start + text.length, text };
  const inside: Piece[] = [];
  for (const match of text.matchAll(valuePattern(locales))) {
    if (match.groups?.time || !/\d/.test(match[0]) || inside.length === 20) continue;
    const unit = match.groups?.unit;
    let found = match[0];
    if (unit && !isShortened(found, locales)) {               // the pattern does not tell 5M from 5m, or a billion from 300 B
      if (!/^\s/.test(unit)) continue;
      found = found.slice(0, -unit.length);
    }
    inside.push({ node, start: start + match.index, end: start + match.index + found.length, text: found });
  }
  const [first, second] = inside;
  if (!first || second) return [whole, ...inside];
  const before = text.slice(0, first.start - start);
  if (/[\p{L}\p{N}]/u.test(before + text.slice(first.end - start))) return [whole, first];
  return [/[-−–(]/.test(before) ? whole : first];            // (5.00) and − 5 are less than nothing
}

function clipOf(element: Element | null, clips: Clips): Area {
  if (!element || element === document.body || element === document.documentElement) return { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const known = clips.get(element);
  if (known) return known;
  const { position, overflow, display } = getComputedStyle(element);
  const outer = clipOf(position === 'fixed' ? null : position === 'absolute' ? (element as HTMLElement).offsetParent : element.parentElement, clips);
  const area = overflow === 'visible' || display === 'inline' || display === 'contents' ? outer : meet(element.getBoundingClientRect(), outer);
  clips.set(element, area);
  return area;
}

const meet = (a: Area, b: Area): Area => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
const holds = (area: Area, x: number, y: number): boolean => x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;

/** The places of a piece on the screen, one per line of text, without what the page cuts off. */
export function areasOf({ node, start, end }: Pick<Piece, 'node' | 'start' | 'end'>, clips: Clips): Area[] {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const clip = clipOf(node.parentElement, clips);
  return Array.from(range.getClientRects(), (rect) => meet(rect, clip)).filter((area) => area.right - area.left >= 2 && area.bottom - area.top >= 2);
}

const placesOf = (node: Text, clips: Clips): Area[] => areasOf({ node, start: 0, end: node.length }, clips);

/** `without`: more elements to leave out. */
export function* textsIn(root: Node, without = ''): Generator<Text> {
  const left = notShown + without;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
    if (node.nodeType === Node.TEXT_NODE) return /\S/.test((node as Text).data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    return (node as Element).matches(left) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
  });
  while (walker.nextNode()) yield walker.currentNode as Text;
}

/** The texts that can be seen now, from the top of the document down. */
export function* visibleTexts(clips: Clips): Generator<Text> {
  const range = document.createRange();
  for (const node of textsIn(document.body)) {
    range.selectNodeContents(node);
    const { left, top, right, bottom } = range.getBoundingClientRect();
    if (right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) continue;
    const area = placesOf(node, clips)[0];
    if (area && isShown(node, (area.left + area.right) / 2, (area.top + area.bottom) / 2)) yield node;
  }
}

/** The text at this point of the screen. Next to a text, it is the only one in the element there: the padding of a button or a table cell. */
export function textAt(x: number, y: number): Text | null {
  const clips: Clips = new Map();
  const top = document.elementFromPoint(x, y);
  const range = document.createRange();
  const under = (root: Node): Text | null => {
    let found: Text | null = null;
    for (const node of textsIn(root)) {
      range.selectNodeContents(node);
      if (holds(range.getBoundingClientRect(), x, y) && placesOf(node, clips).some((area) => holds(area, x, y)) && isShown(node, x, y)) found = node;
    }
    return found;
  };
  if (!top || !document.body) return null;
  const found = under(top) ?? under(document.body);
  if (found) return found;
  const [only, second] = textsIn(top);
  const near = only && !second && placesOf(only, clips).some((area) => holds({ left: area.left - 24, top: area.top - 24, right: area.right + 24, bottom: area.bottom + 24 }, x, y));
  return near && isShown(only, x, y) ? only : null;
}

/** What a click here can mean: the whole text and, if the text is not one value, the number or date under the pointer. */
export function piecesAt(node: Text, x: number, y: number, locales: string[]): Piece[] {
  const [whole, ...inside] = piecesOf(node, locales);
  const clips: Clips = new Map();
  const under = inside.length === 1 ? inside[0] : inside.find((piece) => areasOf(piece, clips).some((area) => holds(area, x, y)));
  return [whole, under].filter((piece) => piece !== undefined);
}

/** Whether the text can be seen at this point: it is not hidden and nothing that is drawn lies over it. */
function isShown(node: Text, x: number, y: number): boolean {
  const parent = node.parentElement;
  if (!parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  if (document.elementFromPoint(x, y)?.contains(node)) return true;
  const isOff = (element: Element): boolean => getComputedStyle(element).pointerEvents === 'none';
  if (isOff(parent) && !isOff(document.body)) return true;   // the browser does not name it at any point; body is off while a dialog library covers the page
  for (const element of document.elementsFromPoint(x, y)) {
    if (element.contains(node)) return true;                 // only see-through elements above it, such as a link stretched over a whole card
    if (draws(element, x, y)) return false;
  }
  return false;
}

function draws(element: Element, x: number, y: number): boolean {
  if (element.matches('img, video, canvas, iframe, object, embed, input, textarea, select')) return true;
  return [null, '::before', '::after'].some((part) => {
    const { content, backgroundImage, backgroundColor } = getComputedStyle(element, part);
    if (part ? content === 'none' : !holds(element.getBoundingClientRect(), x, y)) return false;
    const alpha = /^rgba|\//.test(backgroundColor) ? /([\d.]+%?)\)$/.exec(backgroundColor)?.[1] ?? '1' : '1';
    return backgroundImage !== 'none' || parseFloat(alpha) > 0.1;
  });
}
