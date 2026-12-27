# Known limits

The short list is in the [README](../README.md#known-limits). This is the full one, for version 0.1.0.

## Where it runs

- macOS and Linux have not been tried. Neither have Firefox and Safari, or pnpm, Yarn and Bun.
- Node 22.15 or later, without `--no-experimental-require-module`. On an older Node your app runs unwatched.
- Pages opened on your own machine only. Not from a phone, behind a tunnel, in Codespaces or in a VS Code tunnel opened in a browser.
- No script on a page whose Content-Security-Policy header blocks it, or blocks requests to the page's own server. The terminal says so.
- No answers on a page with such a policy in a `<meta>` tag. The card says so.
- No answers on a page opened through another server that changes the `Host` header. The card names the address that works.
- Not supported: `next dev --webpack`, the Edge runtime, HTTPS and HTTP/2 servers, servers that are not Node, production.
- Next.js 16.5.3 is the version tested.

## Databases and libraries

- Postgres only. MongoDB, Redis, MySQL, SQLite and Supabase from the browser are not watched.
- `pg.native` is not watched.
- Tested with `pg` 8.23.1 and `drizzle-orm` 0.45.4.
- Prisma 7: only with `@prisma/adapter-pg`. Other adapters are not watched.
- Prisma 6 with an adapter has not been tested.
- Prisma 5 with an adapter, or an adapter wrapped in another: no current value.
- Raw SQL in Prisma 5 and 6 (`$queryRaw`) has no known table.
- The same raw SQL with the same parameters, in several transactions at the same moment, can be swapped between them.
- A Prisma query made in one request and awaited in another belongs to the second.

## What is seen of a write

- Writes from before the tool started, or from outside your app, are not seen.
- Triggers and cascades are not seen.
- A script that calls `process.exit()` right after its first write never shows that write.
- `select f()` where `f` writes leaves no trace.
- A change of a foreign key by `connect`, `disconnect` or `connectOrCreate` is not tied to its column.
- A row whose primary key changes counts as a new row.
- A column with `@updatedAt` is only ever "maybe written by".
- `money` and `timetz` values through Prisma are not followed.
- Two `timestamptz` keys less than 1 ms apart count as one row.
- A partition used under its own name counts as another table.
- A `search_path` changed inside a function, or by `set role`, is not noticed.
- After `set search_path`, a table name without a schema may stay unknown.

## Which cell a value is

- A strong match can be wrong: a number the page or the server made up can equal a stored one.
- A row number such as `{i + 1}` in a sorted list can be such a number.
- `order.total` shown inside a line whose own `total` is equal can be matched to the line.
- Server rendered pages often give a weak match.
- Without the primary key in the result or the condition: table and column only, no history.
- Only the first 200 rows of a list are looked at.
- Once the history is full, `/orders?page=2` can stand in for `/orders?page=1`: a value may be matched to a row that only the other page shows.
- JSON, arrays, binary data, intervals and texts over 2,000 characters are not compared.
- Dates are read in the languages of the browser. A page that fixes another format may not be matched.
- `timestamptz` before about 1910 on Prisma 7, and `inet` networks on Prisma 5 and 6, can look wrong.
- With about 100,000 objects on a page, a press of Alt takes close to a second and every match is weak.

## The causes

- A single digit gets no cause unless a React object confirms the cell.
- "Lost write" is said for numbers, or when a value was written back unchanged. Not for other lost text.
- Two fast clicks on a plus and minus control can be named a lost write.
- Two clicks on "+100" that both write the same value are not.
- A value that one request read and its child request wrote is not named.
- Two writes less than 100 ms apart from two processes may give no cause.
- "Stale screen" is not said for a change made by the request that read the value, or by a request of the page that no click started.
- "Not saved" is not said when the request goes on to a local server that runs without the tool.

## The page and the card

- Form fields are not looked at.
- Text inside iframes and inside your app's own shadow DOM is not found.
- A click more than 24 px from a text opens nothing.
- Text on the card cannot be selected with the mouse. Use "Copy for AI".
- A `fetch` POST answered with a redirect shows the id of the final GET.
- A form sent without JavaScript is not linked to its click.
- Nothing shows while the page is still loading and React has not taken over.
- With very long values the likely cause can be below the visible part of the card.
- After a server restart there is no current value until the new process has run a query.
- No current value for a `pg` client that connects through its own `stream`, as with the Cloud SQL connector.
- Settings made with `SET` after connecting are not copied to the tool's connection.
- A short-lived database password can expire for the tool's connection.
- A row hidden by row level security cannot be read.

## Secrets

- Masking goes by the names of columns. A secret under another name is shown.
- A secret that the app only wrote with an `INSERT` without `RETURNING` is not known, so it can show in a label.

## Terminal and lines of code

- Terminals share one history only if they run the same version of But Why.
- On Windows, after Ctrl+C, `cmd.exe` can still ask to terminate the batch job of `npx`.
- On Windows, an app that needs long to shut down can outlive the command.
- On Windows, a command with a line break in an argument is refused.
- Ctrl+C has not been tried by hand in a visible terminal window.
- Code that still runs after its file was edited shows no line. `.cts`, `.mts` and ES modules under `tsx` may show a wrong one.
- An error's stack can have one extra line: from the tool while a CommonJS file loads or inside a `pg` callback, and from Node 22 in socket callbacks.
