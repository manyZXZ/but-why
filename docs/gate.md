# The gate: from the screen to the line of code in real Next.js apps

**Passed on 27 December 2026: 17 of 17 tests.** The seven tests for Node 26.15.1 ran on the code with all parts of the tool merged, the ten for the older Node versions before that.

`next dev` bundles Drizzle and generated Prisma clients into files of its own. The whole project depends on one question: do the hooks still see each query there, and can a value on the screen be followed back to the line that wrote it? If Drizzle or Prisma 7 had failed on any of the Node versions below, the project would have stopped here.

## What was run

`npm run build && node --test --test-concurrency=1 test/integration/gate.test.mjs`, on Windows 11.

Everything is real: `next dev` with an empty `next.config`, Postgres, and Chrome. Each test starts its own copy of an app from `fixtures/next/` with its own database. In the first fourteen tests the hooks report to the test itself, not to the collector. The last three run the finished tool.

Twelve tests, one per library and Node version:

1. Open `/client`, click "Buy" and take the text "20" from the screen. It has to lead to the line in `app/api/me/route.ts` that read it and to the line in `app/api/buy/route.ts` that wrote it.
2. The same on `/server`, a page that is rendered on the server.
3. Send 20 requests at once while the table is locked, so that queries have to wait for a free connection. Each request must have read its own row and no other.
4. The tool must not have written anything to the app's terminal. It does that when it turns itself off.

Two more tests open a route that has no database, then add the first Drizzle import and query to it while the server runs. The lines must be right there and in `POST /api/buy`.

Three more tests, one per library on Node 26.15.1, open `/players/2?size=5`. A server component awaits `params` and `searchParams` there and makes a list from the database, and the layout around it calls `use(params)` in the browser. The test holds Alt and clicks the balance in the first two rows:

1. The browser console must hold exactly the same messages after the clicks as before Alt. Next.js writes an error there when somebody looks into `params`. Only the browser's own 404 for the missing icon is left out.
2. Each card must name the right row, though every balance is 50, and the line in `app/players/[page]/page.tsx` that read it.

## Result

| | Node 22.15.0 | Node 22.24.0 | Node 24.24.0 | Node 26.15.1 |
|---|---|---|---|---|
| Drizzle 0.45.4 | passed | passed | passed | passed |
| Prisma 7.10.1 (`prisma-client`, `@prisma/adapter-pg`) | passed | passed | passed | passed |
| Prisma 6.19.3 (`prisma-client-js`, client inside the project) | passed | passed | passed | passed |
| Drizzle that arrives while the server runs | not run | passed | not run | passed |
| Alt on a page that uses `params`, all three libraries | not run | not run | not run | passed |

Next.js 16.5.3 (Turbopack), React 19.3.1, `pg` 8.23.1, PostgreSQL 19.0, Chrome 159.

The gate can fail. Without the rule for hot updates, both tests with the late Drizzle fail. When the pool hands a waiting query to the wrong request, the Drizzle test fails. When the page script looks into `params`, all three tests with Alt fail with the error "params are being enumerated".

## What it found

On Node 26 the tool turned itself off as soon as the first page was opened. Next.js then asks npm's registry about security advisories. From Node 26 on, `fetch` does that over HTTP/2 and reports the answer's headers in another form, which the hook for outgoing requests did not expect. This is fixed in `src/preload/http.ts`.

## Not covered

macOS, Linux, `next dev --webpack`, the edge runtime, and Prisma 5 inside Next.js.
