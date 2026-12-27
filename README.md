# But Why

Alt+click a wrong value in your running app. See which database cell it came from, which line of code wrote it and the likely cause.

```sh
npx but-why npm run dev
```

Your code and your configuration stay as they are.

<!-- TODO(round 2): docs/assets/xray.png, the page with Alt held -->
<!-- TODO(round 2): docs/assets/card.png, the card of the same value -->

[Türkçe](docs/README.tr.md)

## Why

When your AI writes the code and a number on the screen is wrong, you can only tell it "this is wrong, fix it". It does not see which record the number came from, who wrote it or whether the last request failed. So it guesses.

But Why finds that out from your running app and gives you the evidence as text.

## Use it

1. Put `npx but-why` in front of your usual command. If your front end and your server run in two terminals, do it in both. They share one history.
2. Open the app in your browser and hold **Alt**. Values with a known source get a line under them. A value that is out of date on the screen lights up yellow. The corner shows how the last action ended.
3. **Alt+click** a value. The card shows the source, when it was read, which line wrote it and what it was before.
4. Press **Copy for AI** and paste the text into Claude Code, Cursor or any other assistant. The card shows you the text first, as it is.

Press Alt twice to lock the mode, and Esc to close. If the thing you miss is not on the screen at all, click the last action in the corner.

<!-- TODO(round 2): a real copied text, taken from the example app -->

The card follows the language of your browser and the terminal follows the language of your shell. Both speak English and Turkish.

## What it tells you

| Diagnosis | When |
|---|---|
| **Not saved** | Your last click sent a request and But Why saw no confirmed write: the request failed, a write failed or was rolled back, or a write changed 0 rows. |
| **Stale screen** | The cell changed after the page read it, and the screen still shows the old value. |
| **Lost write** | The request that wrote last had read the value before, another request wrote in between, and the last write did not see it. |

"Not saved" reports only what the tool saw. The other two depend on finding the right cell, so the card calls them a likely cause and shows how strong the match is. When none of the three fits, you get the history and no cause.

### How sure it is

| Card says | Meaning |
|---|---|
| strong match | The value, its column and the id of its row reached the page together. |
| weak match | The value equals one cell, with no other trace. Common on server rendered pages. |
| may have come from a cache | The page did not read the cell, but an older request of the same session did. |
| a list of cells | Several cells fit. You pick one. |
| computed, or not found | The value is not in a cell as it is. The card lists what was read instead. |

It never says it is certain. A strong match can still be wrong: a constant in your code, or a number your code computed, can equal a stored value, and the page cannot tell them apart.

## How it works

The command loads a small module into the Node processes of your app. The module hooks into `pg`, Drizzle and Prisma while they load, and sends what it sees to a collector on `127.0.0.1`. The collector runs inside the `but-why` command. It reads the SQL with Postgres's own parser, keeps the history in memory and finds the source of the value you click. A script added to your page catches the click and draws the card.

The tool does not change your SQL and does not call your queries a second time. To show the current value of a cell, it opens its own connection that can only read. If the tool fails, it switches itself off and your app goes on.

## What it works with

<!-- TODO(round 2): check this table against the final test runs -->

| | |
|---|---|
| Node | 22.15 or later |
| Database | Postgres |
| Libraries | `pg`, Drizzle, Prisma 5, 6 and 7 (Prisma 7 with `@prisma/adapter-pg`) |
| Web | Next.js 16 with Turbopack, or Vite with Express, Fastify or Hono |
| React | 18 and 19 |
| Systems | Tried on Windows. macOS and Linux have not been tried yet. |

<!-- TODO(round 2): measured numbers: time from the command to the first card, package size, planted bugs found, healthy pages with a diagnosis, and on which versions -->

## What it cannot see

- **Other databases.** MongoDB, Redis, MySQL and SQLite are not watched. Neither are the `postgres`, Neon, libSQL and Supabase clients. The terminal says so when it finds one in your project.
- **Supabase called from the browser.** The tool sees your Node server only.
- **Servers that are not Node**, the Edge runtime of Next.js, and production.
- **`next dev --webpack`** has not been tried.
- **Vite with HTTPS.** That server is not watched.
- **Form fields.** A value in an input may not be saved yet, so the card says it does not look there.
- **Raw SQL in Prisma 5 and 6** (`$queryRaw`): the table is unknown. You see the request and the line of code.
- **Writes from before the tool started**, or from outside your app. The card says it did not see the change.
- **Rows without an id in the query.** If the primary key is in neither the result nor the condition, you get the table and column, without history or diagnosis.

<!-- TODO(round 2): a setup that fails the final tests goes here -->

## Privacy

- Everything stays on your computer. There is no account, no cloud and no telemetry.
- The history is in memory only. It is gone when the command ends, and the oldest entries drop when it is full.
- The collector listens on `127.0.0.1`. The page script is not added when the page is opened from another machine, such as a phone on your network.
- The copied text holds the clicked value and its history, the label next to it, table and column names, the row id, file paths and request paths without query parameters. When it needs other rows too, only their numbers, dates and true or false values go in.
- Columns named like passwords, keys and tokens are masked. A secret in a column with another name is not, so read the text before you paste it.
- With `NODE_ENV=production` it watches nothing.

## Development

```sh
npm ci
npm run build
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
