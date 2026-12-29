import type { ActionCard, Card } from '../collector/card.js';
import type { Source } from '../collector/match.js';
import type { CodeHint } from '../shared/code.js';
import { onlyReads } from '../shared/rules.js';
import { actionView, cardView, openLine, type CardView } from '../shared/sentences.js';
import { texts, type Lang } from '../shared/text.js';
import type { Shown } from '../shared/value.js';
import { Box, noteToggle, type Look, type Mark } from './box.js';
import { beginSearch, evidenceFor, labelFor } from './evidence.js';
import { ask, listen, onRemove, quietly, settled, type NoAnswer, type PageRequest } from './net.js';
import { lookAt, settle } from './supabase.js';
import { hintFor } from './places.js';
import { areasOf, piecesAt, piecesOf, textAt, visibleTexts, type Area, type Clips, type Piece } from './pick.js';
import { whenReady } from './ready.js';

type Kind = Source['kind'];
type Answer = { kind: Kind; stale: boolean };
interface Question { piece: Piece; shown: Shown; label: string | null; anchor: Area }

const POINTER = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick'] as const;
const MOST = 300;                                            // texts asked at once
const TWICE = 400;                                           // ms from letting Alt go to pressing it again: that locks the mode
const RANK: Kind[] = ['missing', 'computed', 'candidates', 'cache', 'weak', 'strong'];
const LINES: Partial<Record<Kind, Mark['look']>> = { strong: 'strong', weak: 'weak', cache: 'weak' };

/** Alt, the lines under the values, the last action in the corner and the card. Its listeners must be the first ones on the page. */
export function startUi(): void {
  const lang: Lang = /^tr\b/i.test(navigator.language) ? 'tr' : 'en';
  const words = texts[lang].page;
  let box: Box | null = null;                                // from the first press of Alt on, once the page can take it
  let mode: 'off' | 'held' | 'locked' = 'off';
  let tapped = -Infinity, alone = false;                     // when Alt was let go, if nothing else happened while it was down or since
  let escaping = false;                                      // Esc was the tool's when it went down
  let gesture: 'ours' | 'page' | null = null;                // who gets the events of the pointer until it is let go
  let look = 0, turn = 0;                                    // the newest search for lines and the newest question; answers to older ones are dropped
  let asked: Question | null = null, prompt = '';            // of the open card
  let action: ActionCard | null = null;
  let frame = 0, again: ReturnType<typeof setTimeout> | undefined, soon: ReturnType<typeof setTimeout> | undefined;

  const later = (ms: number, step: () => unknown): ReturnType<typeof setTimeout> => setTimeout(() => quietly(step), ms);
  const changes = new MutationObserver((records) => quietly(() => { if (records.some(({ target }) => target !== box?.host)) moved(); }));
  const watch = (): void => changes.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  onRemove(() => {
    changes.disconnect();
    box?.host.remove();
  });

  // ---- Alt and Esc

  listen('keydown', (event) => {
    if (box?.holds(event)) event.stopImmediatePropagation();
    if (event.key === 'Escape') return escape(event);
    if (event.key !== 'Alt') return busy();
    event.preventDefault();                                  // else the browser's menu takes the focus
    if (event.repeat || mode === 'locked') return;
    alone = true;
    enter(event.timeStamp - tapped < TWICE ? 'locked' : 'held');
  });
  listen('keyup', (event) => {
    if (box?.holds(event)) event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      if (escaping) swallow(event);
      escaping = false;
    }
    if (event.key !== 'Alt') return;
    event.preventDefault();
    if (mode !== 'held') return;
    if (alone) tapped = event.timeStamp;
    leave();
  });
  // Alt+Tab: the key goes up in another window.
  const lost = (): void => {
    busy();
    if (mode === 'held') leave();
  };
  listen('blur', ({ target }) => { if (target === window) lost(); });
  listen('visibilitychange' as 'blur', lost);
  listen('pointermove', heed);
  listen('wheel', (event) => { if (box?.holds(event)) event.stopImmediatePropagation(); });       // a dialog that locks the page's scrolling would stop the card's too

  /**
   * Every event of the mouse tells whether Alt is down. The keys tell it only while the page has the keyboard, and not the editor, the
   * DevTools or the address bar. A mere move does not turn the mode on: Alt is also down when somebody comes back with Alt+Tab.
   */
  function heed(event: MouseEvent): void {
    if (!event.isTrusted) return;
    if (mode === 'held' && !event.altKey) leave();
    if (event.type === 'pointerdown' && event.altKey && !draws(event) && !['Control', 'Shift', 'Meta', 'AltGraph'].some((key) => event.getModifierState(key))) enter('held');
  }

  /** Something else happened: this is not one of two taps on Alt. */
  function busy(): void {
    alone = false;
    tapped = -Infinity;
  }

  /** Closes the card, then the locked mode. The app must not see the key, or its dialog closes too. */
  function escape(event: KeyboardEvent): void {
    if (!event.repeat) escaping = !!box?.card || mode === 'locked';
    if (!escaping) return;
    swallow(event);
    if (event.repeat) return;
    if (box?.card) close();
    else leave();
  }

  function swallow(event: Event): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // ---- The pointer

  for (const type of POINTER) listen(type, (event) => {
    const mine = box?.holds(event) ?? false;
    // Enter, an access key or a call of `click()`. The app needs it: no person has clicked a value.
    if (type === 'click' && !mine && !gesture && (event as PointerEvent).pointerType === '') return;
    busy();
    heed(event);
    if (type === 'pointerdown') gesture = mine || (mode !== 'off' && !draws(event)) ? 'ours' : 'page';
    const ours = gesture ? gesture === 'ours' : mine || mode !== 'off';
    if (type === 'pointerup') later(0, () => { gesture = null; });       // the click belongs to it and comes in the same task
    if (!ours) {
      if (type === 'pointerdown') close();
      return;
    }
    swallow(event);
    if (mine && type === 'click') press(event);
    if (!mine && type === 'pointerdown' && event.button === 0) pick(event);
  });
  listen('pointercancel', () => { gesture = null; });

  /** Alt on a canvas is the app's: drawing apps drag with it, and no value can be there. Anywhere else a press beside a value could buy or delete something. */
  function draws(event: MouseEvent): boolean {
    return event.altKey && event.composedPath()[0] instanceof HTMLCanvasElement;
  }

  /** A click inside the box. */
  function press(event: Event): void {
    const target = event.composedPath().find((node): node is HTMLElement => node instanceof HTMLElement && !!node.dataset.do);
    const [what, choice] = target?.dataset.do!.split(' ') ?? [];
    if (what === 'close') close();
    if (what === 'text') box!.showText(target!.ariaExpanded !== 'true');
    if (what === 'copy') void quietly(() => copy(target!));
    if (what === 'confirm') window.open(`http://${location.hostname}:${choice}/confirm?lang=${lang}`, '_blank', 'noopener');
    if (what === 'choose' && asked) answer([asked], Number(choice));
    if (what === 'action' && action) {
      turn++;
      asked = null;
      show(actionView(action, lang), { names: namesIn(action), match: null, stale: false, prompt: action.prompt }, null);
    }
  }

  // ---- Lines and the last action, while the mode is on

  function enter(next: 'held' | 'locked'): void {
    if (mode !== 'off') return;
    mode = next;
    const mine = ++look;
    whenReady(() => {
      if (mine !== look) return;
      box ??= new Box();
      box.raise();
      watch();
      refresh(false);
    });
  }

  function refresh(still: boolean): void {
    void quietly(() => underline(still));
    void quietly(lastAction);
  }

  function leave(): void {
    mode = 'off';
    look++;
    clearTimeout(again);
    clearTimeout(soon);
    rest();
  }

  /** The mode is off. What stays is an open card and a frame around its value. */
  function rest(): void {
    if (!box) return;
    if (!box.card) changes.disconnect();
    box.rest();
    frameValue();
  }

  listen('scroll', moved);
  listen('toggle', (event) => {                              // a menu opens and closes without a change in the document
    if (event.target === box?.host) return;
    noteToggle(event);
    moved();
  });
  listen('resize', () => {
    moved();
    box?.stay();
  });

  /** The page moved or changed: the lines follow at once, and what is new is asked when it is quiet. */
  function moved(): void {
    if (!box || (mode === 'off' && !box.card)) return;
    frame ||= requestAnimationFrame(() => quietly(() => {
      frame = 0;
      if (mode === 'off' && !box!.card) return;
      box!.raise(true);                                      // a dialog or a menu has opened, or closed with the box in it
      box!.follow();
    }));
    if (mode === 'off') return;
    clearTimeout(again);
    again = later(150, () => refresh(true));
  }

  async function underline(still: boolean): Promise<void> {
    const mine = ++look, locales = pageLocales(), pieces: Piece[] = [];
    for (const node of visibleTexts(new Map())) {
      pieces.push(...piecesOf(node, locales));
      if (pieces.length >= MOST) break;
    }
    pieces.length = Math.min(MOST, pieces.length);
    beginSearch();
    const items = pieces.map((piece) => shownFor(piece, locales));
    const answers: Answer[] | NoAnswer = items.length ? await question('xray', { items }) : [];
    if (mine !== look || !Array.isArray(answers)) return;
    const marks: Mark[] = [];
    let whole: Text | null = null;                           // has a line of its own, so the numbers in it need none
    for (const [index, { kind, stale }] of answers.entries()) {
      const piece = pieces[index]!, line = stale ? 'stale' : LINES[kind];
      if (!line || piece.node === whole) continue;
      if (piece.text === piece.node.data.trim()) whole = piece.node;
      marks.push({ piece, look: line });
    }
    box!.setMarks(marks, still);
  }

  async function lastAction(): Promise<void> {
    clearTimeout(soon);
    const open = unanswered();
    const answer: ActionCard | NoAnswer | null = open ? null : await question('last', { tab: window.__BUT_WHY_PAGE__.tab, page: location.pathname, lang });
    action = answer && !('error' in answer) ? answer : null;
    if (mode === 'off') return;
    corner(open && openLine(open, lang), answer && 'error' in answer && answer.why ? sorry(answer).join(' ') : words.hint);
    if (open?.running) soon = later(250, lastAction);        // its answer may leave the page as it is
  }

  /** `line`: a last action that only the page knows about. `hint`: what stands there without one. */
  function corner(line: string | null, hint: string): void {
    line ??= action?.line ?? null;
    box!.setCorner({ line, dot: !!action?.diagnosis, opens: !!action, hint: mode === 'locked' ? words.locked : line === null ? hint : null });
  }

  /** The newest click led to a request that has no answer, or none yet. The collector cannot connect the two. */
  function unanswered(): PageRequest | null {
    const sent = window.__BUT_WHY_PAGE__.requests.filter(({ clickId, method }) => clickId !== null && !onlyReads(method));
    const newest = sent.filter(({ clickId }) => clickId === sent.at(-1)!.clickId);
    if (newest.some(({ status }) => status !== null)) return null;
    return newest.find(({ running }) => running) ?? newest[0] ?? null;
  }

  // ---- The card

  function pick({ clientX: x, clientY: y, target }: MouseEvent): void {
    const mine = ++turn, field = target instanceof Element ? target.closest('input, textarea, select') : null;
    const node = field ? null : textAt(x, y);
    if (!field && !node) return close();
    whenReady(() => {
      if (mine !== turn) return;
      if (!node) {
        asked = null;
        return show(only(words.formField), plain, field!.getBoundingClientRect());
      }
      const locales = pageLocales(), clips: Clips = new Map();
      beginSearch();
      answer(piecesAt(node, x, y, locales).map((piece) => ({ piece, label: labelFor(node, piece.text), shown: shownFor(piece, locales),
        anchor: areasOf(piece, clips).find((area) => y >= area.top && y <= area.bottom) ?? { left: x, right: x, top: y, bottom: y } })));
    });
  }

  /** Opens the card about the one of these that the collector knows best. */
  function answer(questions: Question[], choice?: number): void {
    const mine = ++turn;
    const slow = later(150, () => { if (mine === turn) show(only(words.looking), plain, questions.at(-1)!.anchor, 410); });
    void quietly(async () => {
      let best = questions[0]!, asks = best;
      if (questions[1]) {
        const answers: Answer[] | NoAnswer = await question('xray', { items: questions.map(({ shown }) => shown) });
        const [whole, part] = Array.isArray(answers) ? answers.map(({ kind }) => RANK.indexOf(kind)) : [];
        if ((part ?? 0) > (whole ?? 0) || !whole) best = questions[1];
      }
      asks = best;
      const about = (code?: CodeHint): Promise<Card | NoAnswer> => question('card', { shown: best.shown, label: best.label, page: location.pathname, lang, choice, code });
      let card = await about();
      if (!('error' in card) && (card.source.kind === 'missing' || card.source.kind === 'computed') && mine === turn) {
        const whole = questions[0]!;                         // "1.499 TL": the number alone is not what somebody wrote
        if (best !== whole && isAmount(whole.shown.text)) best = whole;
        const found = await about(await hintFor(best.piece.node));
        if (!('error' in found) && found.inCode) card = found;
        else best = asks;
      }
      clearTimeout(slow);
      if (mine !== turn) return;
      asked = best;
      if ('error' in card) show(only(...sorry(card)), card.why === 'key' ? { ...plain, confirm: card.port! } : plain, best.anchor);
      else {
        const t = texts[lang].card, { kind } = card.source;
        show(cardView(card, lang), { names: namesIn(card), match: kind === 'strong' || kind === 'weak' || kind === 'cache' ? { text: t[kind], kind } : null,
          stale: card.diagnoses.some((diagnosis) => diagnosis.kind === 'stale'), prompt: card.prompt }, best.anchor);
      }
      frameValue();
    });
  }

  /** Why there is no answer: a title and what stands below it. */
  function sorry({ error, why }: NoAnswer): string[] {
    return why === 'address' ? words.address(location.host, error) : why ? words[why] : words.failed(error);
  }

  function show(view: CardView, how: Look, anchor: Area | null, room = 0): void {
    prompt = how.prompt ?? '';
    box ??= new Box();
    box.raise();
    watch();
    box.open(view, how, words, anchor, room);
  }

  /** The value that the open card is about gets a frame once the lines are gone. */
  function frameValue(): void {
    if (mode === 'off' && asked && box!.card) box!.setMarks([{ piece: asked.piece, look: 'asked' }]);
  }

  function close(): void {
    turn++;
    asked = null;
    box?.close();
    if (mode === 'off') rest();
  }

  async function copy(target: HTMLElement): Promise<void> {
    let done = true;
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      // The page's `Permissions-Policy` or the frame it is in can forbid this. The old command still copies: this listener hands it the text.
      done = false;
      const give = (event: ClipboardEvent): void => {
        swallow(event);
        event.clipboardData?.setData('text/plain', prompt);
        done = true;
      };
      window.addEventListener('copy', give, true);
      document.execCommand('copy');
      window.removeEventListener('copy', give, true);
    }
    target.textContent = done ? words.copied : words.notCopied;
    box!.showText(true);
    later(2000, () => { target.textContent = words.copy; });
  }

  // ---- What the collector gets

  /** Asks it once it knows of every request that the page has seen the answer of. */
  async function question(name: 'xray' | 'card' | 'last', body: object): Promise<any> {
    await settled();
    await settle();
    const asks = (more?: object): Promise<any> => ask(name, { requestIds: window.__BUT_WHY_PAGE__.requests.map(({ id }) => id).filter((id) => id !== null), ...body, ...more });
    const answer = await asks();
    // Only the page can look into this database.
    return answer?.look ? asks({ now: await lookAt(answer.look) }) : answer;
  }

  function shownFor({ node, text }: Piece, locales: string[]): Shown {
    return { text, locales, ...evidenceFor(node, text, locales, window.__BUT_WHY_PAGE__.requests) };
  }
}

const plain: Look = { names: [], match: null, stale: false, prompt: null };
const only = (title = '', ...notes: string[]): CardView => ({ title, lines: [], list: null, notes, causes: [] });

/** The words of a card that are names or values and not prose: tables, columns, keys, requests, lines of code. */
function namesIn(part: unknown, names: string[] = []): string[] {
  if (typeof part !== 'object' || part === null) return names;
  const { table, column, key, value, stored, text, file, line, method, path, form, name, written } = part as Record<string, unknown>;
  if (typeof written === 'string') names.push(written);
  for (const one of [table, column, value, stored, text, form, name]) if (['string', 'number', 'boolean'].includes(typeof one) && String(one).length <= 40) names.push(String(one));
  if (typeof key === 'object' && key !== null) names.push(Object.entries(key).map(([name, id]) => `${name} = ${id}`).join(', '));
  if (file) names.push(`${file}:${line}`);
  if (method) names.push(`${method} ${path}`);
  for (const inside of Object.values(part)) namesIn(inside, names);
  return names;
}

/** A number with nothing but its currency or a percent sign. */
const isAmount = (text: string): boolean => /^(?:(?:\p{Sc}|%|\p{Lu}{2,3})\s?)?\d[\d.,\s]*(?:\s?(?:\p{Sc}|%|\p{Lu}{2,3}))?$/u.test(text);

/** Numbers and dates are written the way of the browser's language or of the page's. */
function pageLocales(): string[] {
  const locales = [new Intl.DateTimeFormat().resolvedOptions().locale];
  try {
    locales.push(...Intl.getCanonicalLocales(document.documentElement.lang || []));
  } catch {
    // no language: `en_US`, or a template's placeholder
  }
  return [...new Set(locales)];
}
