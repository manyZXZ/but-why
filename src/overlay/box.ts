import type { CardView } from '../shared/sentences.js';
import { areasOf, type Area, type Clips, type Piece } from './pick.js';
import { home } from './ready.js';
import { css } from './style.js';

export interface Mark { piece: Piece; look: 'strong' | 'weak' | 'stale' | 'asked' }
/** What the sentences of a card do not say about themselves. */
export interface Look {
  names: string[];                                           // words that are set like code
  match: { text: string; kind: 'strong' | 'weak' | 'cache' } | null;   // underlined like the value on the page
  stale: boolean;
  prompt: string | null;
  confirm?: number;                                          // the port where this browser can show that it runs on the app's machine
}
export interface Words { showText: string; copy: string; close: string; confirm: string }

const EDGE = 12;                                             // px between the card and the window
const order = new WeakMap<EventTarget, number>();            // of the dialogs and menus as they opened: the last one lies on top
let openings = 0;

/** Has to hear of every `toggle` on the page. */
export function noteToggle({ target, newState }: ToggleEvent): void {
  if (newState === 'open') order.set(target!, ++openings);
}
const topmost = <E extends Element>(all: Iterable<E> | ArrayLike<E>): E | undefined => Array.from(all).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)).at(-1);

/** An element with a class and its contents. Values only ever get in as text. */
function make<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, ...inside: (Node | string)[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (name) element.className = name;
  element.append(...inside);
  return element;
}

/** What a click does stands on the button: the listener on the window runs it, the button itself never gets the event. */
function button(name: string, action: string, ...inside: (Node | string)[]): HTMLButtonElement {
  const element = make('button', name, ...inside);
  element.type = 'button';
  element.dataset.do = action;
  return element;
}

/** A sentence with the known names in it set like code. A long path breaks after a slash. */
function sentence(text: string, { names, match }: Look): (Node | string)[] {
  const known = [...new Set(match ? [...names, match.text] : names)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!known.length) return [text];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(${known.map((name) => name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
  return text.split(pattern).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part === match?.text) return make('span', `match ${match.kind}`, part);
    return make('code', '', ...part.split(/(?<=[^\s/]\/)/).flatMap((piece, at) => at ? [document.createElement('wbr'), piece] : [piece]));
  });
}

/** Everything the tool draws on the page: lines under values, the last action in the corner and the card. */
export class Box {
  readonly host = document.createElement('but-why');
  card: HTMLElement | null = null;
  private readonly root = this.host.attachShadow({ mode: 'open' });
  private readonly lines = make('div', 'marks');
  private corner: HTMLElement | null = null;
  private inCorner = 'null';
  private marks: Mark[] = [];

  constructor() {
    // The box can be in a menu or a dialog of the page before React has taken it over. React then compares what is there with what it
    // would have made itself, and skips every node that says it is neither an element nor a text.
    Object.defineProperty(this.host, 'nodeType', { value: Node.PROCESSING_INSTRUCTION_NODE });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    this.root.adoptedStyleSheets = [sheet];
    this.lines.ariaHidden = 'true';
    this.root.append(this.lines);
  }

  holds(event: Event): boolean {
    return event.composedPath().includes(this.host);
  }

  /** While a modal dialog is open, only what is inside it can be clicked. An open menu closes at every click outside it. */
  private holder(): Element {
    const dialog = topmost(document.querySelectorAll('dialog:modal')) ?? home() ?? document.body;
    if (!this.host.showPopover) return dialog;
    return topmost(Array.from(dialog.querySelectorAll<HTMLElement>(':popover-open')).filter(({ popover }) => popover === 'auto')) ?? dialog;
  }

  /** Puts the box above everything. `moved`: only if the page has taken its place away. */
  raise(moved = false): void {
    const parent = this.holder();
    const moves = this.host.parentNode !== parent;
    this.host.inert = false;                                 // a dialog library shuts off everything beside its dialog
    if (!moves && (moved || this.card)) return;
    if (moves) parent.append(this.host);
    if (!this.host.showPopover) return;
    this.host.popover = 'manual';                            // in the browser's top layer no ancestor cuts it off
    if (this.host.matches(':popover-open')) this.host.hidePopover();
    this.host.showPopover();
  }

  /** Leaves the page as it was, unless a card is open. */
  rest(): void {
    this.setMarks([]);
    this.setCorner(null);
    if (!this.card) this.host.remove();
  }

  setMarks(marks: Mark[], still = true): void {
    this.marks = marks;
    this.follow(still);
  }

  /** Puts the lines where the texts are now. A text that has changed loses its line. */
  follow(still = true): void {
    const clips: Clips = new Map();
    this.lines.classList.toggle('still', still);
    this.lines.replaceChildren(...this.marks.filter(({ piece }) => piece.node.data.slice(piece.start, piece.end) === piece.text).flatMap(({ piece, look }) =>
      areasOf(piece, clips).map(({ left, top, right, bottom }) => {
        const line = make('i', look), around = look === 'stale' || look === 'asked' ? 2 : 0;
        line.style.left = `${left - around}px`;
        line.style.top = `${around ? top - 1 : bottom - 1}px`;
        line.style.width = `${right - left + 2 * around}px`;
        if (around) line.style.height = `${bottom - top + 2}px`;
        line.style.animationDelay = `${Math.round(Math.min(1, left / innerWidth) * 60)}ms`;     // from left to right, all within 200 ms
        return line;
      })));
  }

  setCorner(content: { line: string | null; dot: boolean; opens: boolean; hint: string | null } | null): void {
    const now = JSON.stringify(content);
    if (now === this.inCorner) return;                       // a button must not change under the pointer
    this.inCorner = now;
    this.corner?.remove();
    this.corner = null;
    if (!content) return;
    const { line, dot, opens, hint } = content;
    this.corner = make('div', 'corner');
    this.corner.role = 'status';
    if (line !== null) {
      const inside = [...(dot ? [make('span', 'dot')] : []), make('span', '', line)];
      this.corner.append(opens ? button('', 'action', ...inside) : make('div', 'line', ...inside));
    }
    if (hint !== null) this.corner.append(make('p', '', hint));
    this.lines.after(this.corner);
  }

  /** Opens the card beside this place, or in the corner. `room`: the height to keep free for what comes later. */
  open(view: CardView, look: Look, words: Words, anchor: Area | null, room = 0): void {
    const text = (part: string): (Node | string)[] => sentence(part, look);
    const close = button('close', 'close');
    close.ariaLabel = words.close;
    const body = make('div', 'body');
    if (view.lines.length) body.append(make('dl', '', ...view.lines.flatMap((line) => [make('dt', '', line.name), make('dd', '', ...text(line.text))])));
    if (view.list) {
      const { title, rows } = view.list;
      body.append(make('section', '', make('h3', '', title), make('ul', '', ...rows.map((row) =>
        make('li', '', ...(row.choice === null ? text(row.text) : [button('', `choose ${row.choice}`, ...text(row.text))]))))));
    }
    for (const note of view.notes) body.append(make('p', '', ...text(note)));
    for (const cause of view.causes) body.append(make('section', 'cause', make('span', look.stale ? 'dot stale' : 'dot'),
      make('h3', '', ...text(cause.title)), ...cause.text.map((part) => make('p', '', ...text(part)))));

    for (const hint of view.hints ?? []) body.append(make('section', 'cause hint', make('h3', '', ...text(hint.title)), ...hint.text.map((part) => make('p', '', ...text(part)))));

    const card = make('section', 'card', make('header', '', make('h2', '', ...text(view.title)), close));
    if (body.childNodes.length) card.append(body);
    if (look.prompt !== null) {
      const copied = make('pre', '', ...look.prompt.split(/(?<=\n)/).map((line) => make('span', '', line)));
      copied.hidden = true;
      const show = button('show', 'text', words.showText);
      show.ariaExpanded = 'false';
      card.append(make('footer', '', show, copied, button('copy', 'copy', words.copy)));
    }
    if (look.confirm !== undefined) card.append(make('footer', '', button('copy', `confirm ${look.confirm}`, words.confirm)));
    card.role = 'dialog';                                    // without taking the focus: a `blur` can save or close something in the app
    card.ariaLabel = view.title;
    if (this.card) card.style.animation = 'none';            // it changes in place
    this.card?.remove();
    this.card = card;
    this.root.append(card);
    this.place(anchor, room);
  }

  close(): void {
    this.card?.remove();
    this.card = null;
  }

  /** Shows or hides the text that gets copied. */
  showText(shown: boolean): void {
    const text = this.card?.querySelector('pre');
    if (!text) return;
    text.hidden = !shown;
    this.card!.querySelector('.show')!.ariaExpanded = String(shown);
    this.stay();
  }

  /** Where there is room: below the value, else above or beside it, else over it. */
  private place(anchor: Area | null, room: number): void {
    const { style, offsetWidth: width } = this.card!;
    const height = Math.max(room, this.card!.offsetHeight), gap = 10;
    const across = (left: number): boolean => left >= EDGE && left + width <= document.documentElement.clientWidth - EDGE;
    const along = (top: number): boolean => top >= EDGE && top + height <= innerHeight - EDGE;
    let left = innerWidth, top = innerHeight;                // the corner
    if (anchor) {
      left = anchor.left - 18;                               // the title starts where the value does
      top = [anchor.bottom + gap, anchor.top - gap - height].find(along) ?? NaN;
      if (Number.isNaN(top)) {
        top = anchor.top - 40;
        left = [anchor.right + gap, anchor.left - gap - width].find(across) ?? left;
      }
    }
    style.left = `${left}px`;
    style.top = `${top}px`;
    this.stay();
  }

  /** Moves the card as little as it takes to be whole inside the window. */
  stay(): void {
    if (!this.card) return;
    const { style, offsetWidth, offsetHeight } = this.card, body = this.card.querySelector('.body');
    this.card.classList.toggle('scrolls', !!body && body.scrollHeight > body.clientHeight);
    const within = (at: string, size: number, room: number): string => `${Math.max(EDGE, Math.min(parseFloat(at), room - EDGE - size))}px`;
    style.left = within(style.left, offsetWidth, document.documentElement.clientWidth);
    style.top = within(style.top, offsetHeight, innerHeight);
  }
}
