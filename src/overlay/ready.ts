import { quietly } from './net.js';

/** What React keeps on the node it renders into. `isDehydrated`: it has not taken over yet what the server wrote there. */
interface Root { stateNode: { current: { memoizedState: { isDehydrated?: boolean } | null } } }

function rootAt(node: Node): Root | null {
  const name = Object.keys(node).find((key) => key.startsWith('__reactContainer$'));
  return name ? (node as unknown as Record<string, Root | null>)[name]! : null;
}

/**
 * Where on the page an element that is not its own does no harm, or null while there is no such place.
 * React 18 compares the page with what it would have made itself. One element too many in `<html>`, and it throws the whole page away and
 * says so in the console. At the end of `<body>` it does not mind. Nothing tells that it will come, it can be long after `load`.
 */
export function home(): Element | null {
  if (!document.body) return null;
  const roots = [document, document.documentElement, ...Array.from(document.body.children)].map(rootAt).filter((root) => root !== null);
  if (roots.length) return roots.every(({ stateNode }) => !stateNode.current.memoizedState?.isDehydrated) ? document.documentElement : null;
  return document.readyState === 'loading' ? null : document.body;       // the rest of the page would come after it
}

/** Runs the step as soon as there is such a place: nearly always at once. */
export function whenReady(step: () => void): void {
  if (home()) step();
  else setTimeout(() => quietly(() => whenReady(step)), 50);
}
