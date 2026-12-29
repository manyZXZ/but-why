/**
 * The look of everything the tool draws. A constructed style sheet passes a strict CSP, a `<style>` does not.
 * On the box itself `!important` wins over every rule of the page. Rules of the page do not reach inside.
 */
export const css = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  inset: 0 !important;
  z-index: 2147483647 !important;
  direction: ltr !important;
  pointer-events: none !important;
  color-scheme: dark !important;
}
*, ::before, ::after { box-sizing: border-box; }
[hidden] { display: none !important; }

/* Lines under the values */
.marks i {
  position: absolute;
  height: 2px;
  border-radius: 1px;
  background: #16a34a;
  animation: draw 140ms cubic-bezier(.3, .7, .4, 1) backwards;
}
.marks .weak { background: repeating-linear-gradient(90deg, #16a34a 0 4px, transparent 4px 7px); }
.marks .stale { border-radius: 2px; background: linear-gradient(#dba000, #dba000) bottom / 100% 2px no-repeat, rgb(250 204 21 / .3); }
.marks .asked { border-radius: 4px; background: none; outline: 1.5px solid #16a34a; }
.marks.still i { animation: none; }
@keyframes draw { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0); } }

/* The card and the last action */
.card, .corner {
  position: absolute;
  pointer-events: auto;
  border: 1px solid #353941;
  background: #17191d;
  color: #bfc3cb;
  box-shadow: 0 1px 2px rgb(0 0 0 / .3), 0 12px 36px rgb(0 0 0 / .32);
  font: 13px/20px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.card {
  display: flex;
  flex-direction: column;
  width: 380px;
  max-width: calc(100% - 24px);
  max-height: calc(100% - 24px);
  border-radius: 12px;
  overflow: hidden;
  animation: rise 120ms ease-out;
}
@keyframes rise { from { opacity: 0; transform: translateY(3px); } }
h2, h3, p, dl, dd, ul, pre { margin: 0; padding: 0; }
p, dd, li, h2, h3 { overflow-wrap: anywhere; }
code, pre { font: 350 12px/20px ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
code { color: #eceef1; }
button { all: unset; box-sizing: border-box; cursor: pointer; }
button:focus-visible { outline: 2px solid #7fb2ff; outline-offset: 2px; }

header { display: flex; align-items: flex-start; gap: 8px; padding: 14px 10px 14px 18px; }
h2 {
  flex: 1;
  min-width: 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  color: #f4f5f6;
  font-size: 16px;
  font-weight: 600;
  line-height: 24px;
}
h2 code { color: inherit; font-size: 15px; font-weight: 600; line-height: 24px; }
.close { position: relative; flex: none; width: 26px; height: 26px; margin-top: -1px; border-radius: 6px; }
.close:hover { background: #2a2d34; }
.close::before, .close::after { content: ""; position: absolute; left: 7px; top: 12px; width: 12px; height: 1.5px; border-radius: 1px; background: #a4a9b3; transform: rotate(45deg); }
.close::after { transform: rotate(-45deg); }

.body { overflow: auto; overscroll-behavior: contain; margin-top: -4px; padding: 0 18px 18px; scrollbar-width: thin; scrollbar-color: #4a4f59 transparent; }
.body > * + * { margin-top: 14px; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; }
dt { color: #8d939e; }
.match { text-decoration: underline 1.5px #22b455; text-underline-offset: 4px; }
.match:not(.strong) { text-decoration-style: dashed; }
.match:not(.cache) { white-space: nowrap; }

.cause { display: grid; grid-template-columns: 8px minmax(0, 1fr); gap: 2px 10px; padding: 11px 14px 13px 12px; border-radius: 8px; background: #24272d; }
.cause > * { grid-column: 2; }
.hint { grid-template-columns: minmax(0, 1fr); padding-left: 14px; }
.hint > * { grid-column: 1; }
.cause .dot { grid-column: 1; margin-top: 6px; }
.cause h3 { color: #f4f5f6; font-size: 13px; font-weight: 600; line-height: 20px; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #f0524d; }
.dot.stale { background: #eab308; }

section > h3 { margin-bottom: 6px; color: #8d939e; font-size: 13px; font-weight: 400; line-height: 20px; }
.cause > h3 { margin: 0; }
ul { list-style: none; }
li + li { border-top: 1px solid #2a2d34; }
li { padding: 7px 0; }
li:has(button) { padding: 0; border: 0; }
li:has(button) + li { margin-top: 6px; }
li button { display: block; width: 100%; padding: 8px 12px; border-radius: 8px; background: #24272d; overflow-wrap: anywhere; }
li button:hover { background: #2e323a; }

footer { padding: 0 18px 18px; }
.scrolls footer { padding-top: 14px; border-top: 1px solid #2f333b; }
.show { display: flex; align-items: center; gap: 9px; width: max-content; max-width: 100%; margin: -4px 0 8px; padding: 4px 0; color: #a4a9b3; }
.show:hover { color: #f4f5f6; }
.show::before { content: ""; flex: none; width: 5px; height: 5px; margin: 0 1px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.show[aria-expanded="true"]::before { transform: translateY(-2px) rotate(45deg); }
pre {
  max-height: min(200px, 30vh);
  margin-bottom: 12px;
  padding: 10px 12px;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 8px;
  background: #0f1114;
  color: #ced2d9;
  font-size: 11.5px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  scrollbar-width: thin;
  scrollbar-color: #4a4f59 transparent;
}
pre span { display: block; padding-left: 2ch; text-indent: -2ch; }
.copy { display: block; width: 100%; height: 36px; border-radius: 8px; background: #eceef1; color: #17191d; font-weight: 600; line-height: 36px; text-align: center; }
.copy:hover { background: #fff; }

.corner { right: 16px; bottom: 16px; max-width: min(460px, calc(100% - 32px)); padding: 9px 14px; border-radius: 10px; overflow-wrap: anywhere; }
.corner button, .line { display: flex; align-items: baseline; gap: 9px; color: #f4f5f6; }
.corner button:hover { text-decoration: underline 1px #7b818c; text-underline-offset: 4px; }
.corner .dot { translate: 0 -1px; }

@media (prefers-reduced-motion: reduce) {
  .marks i, .card { animation: none; }
}
`;
