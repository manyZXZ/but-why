// What every test page starts with. The test puts the answers into `window.data` and the page's name into `window.page`.
import React from 'react';
import { createRoot } from 'react-dom/client';

window.requests = [];      // as src/overlay/net.ts keeps them

export async function load(url) {
  const json = structuredClone(window.data[url]);
  window.requests.push({ id: `GET ${url}`, method: 'GET', path: url, status: 200, clickId: null, label: null, json: structuredClone(json) });
  return json;
}

/** A page is a component, or an element that is rendered as it is. */
export function show(pages) {
  const page = pages[window.page];
  createRoot(document.getElementById('root')).render(React.isValidElement(page) ? page : React.createElement(page));
}
