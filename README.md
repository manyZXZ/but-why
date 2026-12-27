# But Why

Alt+click a wrong value in your running app. See which database cell it came from, which line of code wrote it and the likely cause.

```sh
npx but-why npm run dev
```

Your code and your configuration stay as they are.

![A shop page shows Coins 20. The But Why card beside it says: written by "Buy" at app/api/buy/route.ts:17, 150 before that, likely cause lost write.](docs/assets/card.png)

The player had 50 coins, bought for 30 while the daily reward added 100, and should have 120. The screen says 20. The card names the line that wrote it and the likely cause.

[Türkçe](docs/README.tr.md)

## Why

When your AI writes the code and a number on the screen is wrong, you can only tell it "this is wrong, fix it". It does not see which record the number came from, who wrote it or whether the last request failed. So it guesses.

But Why finds that out from your running app and gives you the evidence as text.

## Use it

1. Put `npx but-why` in front of your usual command. If your front end and your server run in two terminals, do it in both. They share one history.
2. Open the app in your browser and hold **Alt**. Values with a known source get a line under them. A value that is out of date on the screen lights up yellow. The corner shows how the last action ended.

   ![The same page with Alt held: lines under the name and the coins, and the last action in the corner.](docs/assets/xray.png)

3. **Alt+click** a value. The card shows the source, when it was read, which line wrote it and what it was before.
4. Press **Copy for AI** and paste the text into Claude Code, Cursor or any other assistant. The card shows you the text first, as it is.

Press Alt twice to lock the mode, and Esc to close. If the thing you miss is not on the screen at all, click the last action in the corner.

This is the text copied from the card in the picture:

```text
Value on screen: 20 (page /client, next to "Coins")
Source: users.coins, id = u1 (strong match)
History, newest first:
  20   POST /api/buy    app/api/buy/route.ts:17   (had read 50: route.ts:10)
  150  POST /api/daily  app/api/daily/route.ts:9
Likely cause: lost write. /api/buy overwrote the 150 written by /api/daily without seeing it.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.
```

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

| | |
|---|---|
| Node | 22.15 or later |
| Database | Postgres |
| Libraries | `pg`, Drizzle, Prisma 5, 6 and 7 (Prisma 7 with `@prisma/adapter-pg`) |
| Web | Next.js 16 with Turbopack, or Vite with Express, Fastify or Hono |
| React | 18 and 19 |
| Systems | Tried on Windows 11. macOS and Linux have not been tried yet. |

## What was tested and measured

All of it on Windows 11, on a Ryzen 7 9700X.

- **Next.js 16.5.3.** A value on the screen was followed to the line that read it and the line that wrote it, with Drizzle 0.45.4, Prisma 7.10.1 and Prisma 6.19.3, on Node 22.15.0, 22.24.0, 24.24.0 and 26.15.1. Details in [docs/gate.md](docs/gate.md).
- **Vite 8.4.6.** Card and copied text were checked with Express, Fastify and Hono.
- **Prisma 5.22.0** was tested on its own, not inside Next.js.
- **First card.** 5.5 and 5.8 seconds in two runs from the command to the card, on the Next.js and Drizzle example. The app's packages were installed, the tool was not.
- **Package.** 360 KB packed.
- **Matching.** On 348 texts chosen to be hard, 143 strong matches were right and 7 were wrong. Every wrong one was a constant or a computed number that equals a stored value.
- **Cost.** 1,000 `pg` queries took 225 ms longer on Node 26.15.1 and 341 ms longer on Node 22.15.0.

<!-- TODO(scenarios): planted bugs found (x of 12) and healthy pages with a diagnosis (y of 6), with the libraries and versions -->

## Known limits

macOS and Linux have not been tried yet.

- Form fields are not looked at. The value in an input may not be saved yet.
- A computed value, such as a total, has no cell behind it, so it gets no history and no diagnosis.
- On server rendered pages the match is often weak, and equal values can give a list to pick from.
- If a row's primary key is in neither the query result nor its condition, you get the table and column only.
- Writes from before the tool started, or from outside your app, are not in the history.
- After a server restart, the card cannot read the current value until the new process has run a query.
- Only Postgres is watched. MongoDB, Redis, MySQL, SQLite and Supabase from the browser are not.
- Raw SQL in Prisma 5 and 6 (`$queryRaw`) has no known table. You see the request and the line.
- Of a long list, only the first 200 rows are looked at. The card says so.
- Fast repeated clicks on a plus and minus control can be reported as a lost write.
- Text inside iframes and inside your app's own shadow DOM is not found.
- The Edge runtime, `next dev --webpack`, Vite with HTTPS and servers that are not Node are not supported or not tested.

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
