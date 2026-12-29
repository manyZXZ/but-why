import { quietly, startNet } from './net.js';
import { watchPlaces } from './places.js';
import { watchSupabase } from './supabase.js';
import { startUi } from './ui.js';

// React compares the document with what the server wrote: the tag has to be gone before it looks.
const tag = document.currentScript as HTMLScriptElement | null;
tag?.remove();

// A page that came through two watched servers has two tags. The first one is of the server that the browser talks to.
// A frame has one only if the app's service worker has asked for it: the server cannot tell it from a page then.
if (window === window.top && !window.__BUT_WHY_PAGE__) {
  quietly(startUi);                                          // first: a click on a value is not one in the app
  quietly(watchPlaces);
  quietly(watchSupabase);
  quietly(() => startNet(tag?.dataset.request ?? null, tag?.dataset.host, tag?.dataset.door));
}
