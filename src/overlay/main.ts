import { quietly, startNet } from './net.js';
import { startUi } from './ui.js';

// React compares the document with what the server wrote: the tag has to be gone before it looks.
const tag = document.currentScript as HTMLScriptElement | null;
tag?.remove();

// A page that came through two watched servers has two tags. The first one is of the server that the browser talks to.
if (!window.__BUT_WHY_PAGE__) {
  quietly(startUi);                                          // first: a click on a value is not one in the app
  quietly(() => startNet(tag?.dataset.request ?? null, tag?.dataset.host));
}
