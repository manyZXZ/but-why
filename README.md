# <img src="https://raw.githubusercontent.com/manyZXZ/but-why/HEAD/docs/assets/logo.png" width="36" align="top" alt=""> But Why

![But Why. Alt+click a wrong value, see which line of code wrote it. Beside it the card of the tool, "Why 20?", with the source, the line that wrote the value and the likely cause.](docs/assets/banner.png)

Alt+click a wrong value in your running app. See which database cell it came from, which line of code wrote it and the likely cause.

A development tool for web apps on Node or Python with Postgres, MySQL or SQLite, on Node also with MongoDB. It runs on your machine and gives you the evidence as text for your AI.

```sh
npx @dotgist/but-why npm run dev
```

There is nothing to install or set up first, and your code and your configuration stay as they are. To keep it in your project, run `npm i -D @dotgist/but-why`. The command stays the same.

An app in Python starts the same way, for example with `npx @dotgist/but-why flask run`. See [With Python](#with-python).

It needs no AI model, no account and no API key. The card works without an AI, and handing its text to one is up to you.

![A shop page shows Coins 20. The But Why card beside it says: written by "Buy" at app/api/buy/route.ts:17, 150 before that, likely cause lost write.](docs/assets/card.png)

The player had 50 coins, bought for 30 while the daily reward added 100, and should have 120. The screen says 20. The card names the line that wrote it and the likely cause.

[Türkçe](docs/README.tr.md)

## Why

When your AI writes the code and a number on the screen is wrong, you can only tell it "this is wrong, fix it". It does not see which record the number came from, who wrote it or whether the last request failed. It has to work that out from the code.

But Why finds that out from your running app and gives you the evidence as text.

## Use it

1. Put `npx @dotgist/but-why` in front of your usual command. If your front end and your server run in two terminals, do it in both. They share one history.
2. Open the app in your browser and hold **Alt**. Values with a known source get a line under them. A value that is out of date on the screen lights up yellow. The corner shows how the last action ended.

   ![The same page with Alt held: lines under the name and the coins, and the last action in the corner.](docs/assets/xray.png)

3. **Alt+click** a value. The card shows the source, when it was read, which line wrote it and what it was before.
4. Press **Copy for AI** and paste the text into Claude Code, Cursor or any other assistant. **The text for your AI** on the card shows it to you first, as it is.

Your AI can also [ask But Why itself](#let-your-ai-ask), without copy and paste.

Press Alt twice to lock the mode, and Esc to close. If the thing you miss is not on the screen at all, click the last action in the corner.

This is the text copied from the card in the picture:

```text
Value on screen: 20 (page /client, next to "Coins")
Source: users.coins, id = u1 (strong match)
Read: GET /api/me, app/api/me/route.ts:7
History, newest first:
  20   POST /api/buy    app/api/buy/route.ts:17   (had read 50: route.ts:10)
  150  POST /api/daily  app/api/daily/route.ts:9
Likely cause: lost write. /api/buy overwrote the 150 written by /api/daily without seeing it.
Task: First confirm this cause in the code, then fix it. Do not touch unrelated code.
```

### With Python

You need Python 3.11 or later and, because the command itself runs on it, [Node.js](https://nodejs.org) 22.15 or later. `npx` comes with Node.js. Put it in front of the command that starts your app, with your virtual environment active as usual:

```sh
npx @dotgist/but-why python manage.py runserver
npx @dotgist/but-why flask run
npx @dotgist/but-why uvicorn main:app --reload
```

You do not install anything into your Python project or its environment. Open the app in your browser. When the terminal says `but-why: ready: hold Alt on the page and click a value`, it works.

It watches Django, Flask and FastAPI, with `sqlite3`, `psycopg` 3, `psycopg2`, PyMySQL or mysqlclient, also under the Django ORM and SQLAlchemy [[CHECK: Django over PyMySQL, fix round 1 of is/mysql]]. Pages drawn by Django or Jinja templates mostly give a weak match. For Django's generic views, such as `ListView`, the card names the request, but no line of code.

If Vite is your front end and you work on Windows, start it and `uvicorn --reload` in two terminals, each with the tool. What does not work with Python stands in the [limits](docs/limits.md#python).

### Let your AI ask

But Why is also an MCP server, so an assistant that speaks MCP can get the text by itself. For Claude Code, run this once in the folder of your project:

```sh
claude mcp add but-why -- npx @dotgist/but-why mcp
```

For an assistant that reads its servers from a JSON file:

```json
{ "mcpServers": { "but-why": { "command": "npx", "args": ["@dotgist/but-why", "mcp"] } } }
```

Then start your app with But Why as usual, Alt+click the wrong value and write "the value I clicked is wrong, why?". Your AI has two questions it can ask:

| Tool | Answer |
|---|---|
| `clicked_value` | The text of the card you opened last, or of up to five. |
| `last_action` | What became of your last click that sent a change to the server. You do not have to hold Alt for this. |

It can only read. If several projects run at once, it hears of the one it works in.

The card follows the language of your browser and the terminal follows the language of your shell. Both speak English and Turkish.

## What it tells you

| Diagnosis | When |
|---|---|
| **Not saved** | Your last click sent a request and But Why saw no confirmed write: the request failed, a write failed or was rolled back, or a write changed 0 rows. If another request of the same click saved something, the card says only part of the click was saved. |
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
| computed, or not found | The value is not in a cell as it is, or it may just as well be computed, such as a count. The card says what it found. |

It never says it is certain. A strong match can still be wrong: a constant in your code, or a number your code computed, can equal a stored value, and the page cannot tell them apart.

### When no database gave the value

A price can also stand in a file. Then the card looks for it in your project and shows one of three things:

| Card says | What you get |
|---|---|
| written by hand | The file and the line, and the other places where the same number stands. You did not click those. |
| a fixed number in the code | The line with the number and the line that puts it on the page. The code says `1499`, the screen shows `1.499 TL`. |
| may be computed | The line that puts it on the page and the name of the value to look for. The tool did not see the calculation. |

The text for your AI names the same lines, so it does not change a twin of the value by mistake. This also works in an app without a database. If it cannot tell which of several places it is, the card says "possible match" and lists them.

## How it works

The command loads a small module into the Node and Python processes of your app. It watches the queries of your database library, keeps their history in memory and adds a script to your page that catches the click and draws the card.

It does not change your queries or run them a second time. To show the current value of a cell it opens its own connection to your database and only reads. With Supabase in the page there is no such connection: the page looks by itself, with the rights that its user has, and it looks once after a `delete()`, because Supabase does not say whether a row went. Queries take a little longer while it watches. If the tool fails, it switches itself off and your app goes on.

## What it works with

| | |
|---|---|
| Node | 22.15 or later, also for an app in Python |
| Python | 3.11 or later, with Django, Flask or FastAPI. Postgres through `psycopg` 3 and `psycopg2`, MySQL through PyMySQL and mysqlclient, SQLite through `sqlite3`. |
| Postgres | `pg` from 8.0.3, `postgres` (postgres.js) from 3.3, Drizzle on both, Prisma 5, 6 and 7 (Prisma 7 with `@prisma/adapter-pg`) |
| MySQL | `mysql2` from 3.9, Drizzle on it |
| SQLite | `better-sqlite3` 12 and 13, Drizzle on it |
| MongoDB | `mongodb` from 6.12, Mongoose from 8.10 |
| Supabase | `@supabase/supabase-js` 2 in the page, as in `from('players').select()`. What your server asks with it is not watched. |
| Web | Next.js 16 with Turbopack, SvelteKit, Nuxt, Astro, or a Node server such as Express, Fastify or Hono, with or without Vite |
| Pages | React 18 and 19 give the strongest matches. Svelte, Vue, Astro and plain HTML work too, with more weak matches. |
| Systems | Tried on Windows 11. On Linux and macOS only the automated tests have run. |

## What was tested

The figures for the example pages and the matching are from Next.js with Postgres.

- **18 example pages** in Next.js, 12 with a planted bug and 6 healthy. 11 bugs got the right cause and the right line of code. No healthy page got a cause. With Prisma 7, 6 and 5 it was the same.
- **Your app.** 87 tests of 9 apps gave the same result with the tool and without it.
- **Matching.** On 348 texts chosen to be hard, 143 strong matches were right and 7 were wrong. Each wrong one was a number that the page made up or the server computed, and that also stood in the row.
- **Versions.** Next.js 16.5.3 with Drizzle 0.45.4 and Prisma 6 and 7 ([details](docs/gate.md)). Vite 8.4.6 with Express, Fastify and Hono. SvelteKit 3.7.0, Nuxt 4.7.1 and Astro 7.5.3.
- **Other databases.** Tested on MySQL 8.4.6 with `mysql2` 3.27.0, SQLite with `better-sqlite3` 13.2.0 and MongoDB 8.0.13 with `mongodb` 6.20.0 and 7.9.0 and Mongoose 8.24.15 and 9.13.7. A bot with a web panel (Fastify, Mongoose, Svelte) gave the same answers and the same output with the tool and without it. Each library was also run in the oldest version named above, and Drizzle back to 0.33. The Next.js example gave the right cell, lines and cause on postgres.js, MySQL, SQLite, MongoDB, Mongoose and Drizzle on MySQL. The SvelteKit, Nuxt, Astro and Express examples did so on `pg`, postgres.js, MySQL and SQLite.
- **Supabase.** `@supabase/supabase-js` 2.121.0 with React in Vite and in Next.js 16, on Postgres behind PostgREST 16.8, the server that Supabase uses. A project at supabase.com has not been tried.
- **Python.** Flask 3.1.3, FastAPI 0.170.9 and Django 6.1.4 on Python 3.15.3, and Django 5.2.19 on Python 3.11.18, each with SQLite, on Windows in Chrome. The card named the right row and the right lines, also for a write that was lost. FastAPI also behind React in Vite [[CHECK: the fastapi case of test/integration/vite.test.mjs]]. On Postgres Flask with SQLAlchemy 2.1.10 and `psycopg2` 2.9.13, FastAPI with SQLAlchemy and `psycopg` 3.3.11, and Django 6.1.4 with `psycopg` [[CHECK: fix round 1 of is/postgres, then its browser runs again]]. On MySQL 8.4.10 Flask with PyMySQL 1.2.4 and Django 6.1.4 with mysqlclient 2.3.2 [[CHECK: fix round 1 of is/mysql and of 5caad2d (is/mysql-kart) joined, then the browser runs again]].
- **Package.** 485 KB packed, 108 files. [[CHECK: counted at the join 823e3df, count again at the last one]]

## Known limits

On Linux and macOS only the automated tests have run, on macOS without the example apps. Nobody has worked with it there yet. With Python nothing has run there. [[CHECK: first CI run]]

- Not watched: Prisma on another database than Postgres, `node:sqlite`, libSQL (Turso), `mariadb`, `pg.native`, `prisma dev`, Redis, `@supabase/supabase-js` on a server and Neon through `@neondatabase/serverless`. Through `pg` or postgres.js a Supabase or Neon database should work like any Postgres, but neither has been tried.
- With Supabase in the page, what a database function (`rpc()`), a trigger or another person wrote is not seen. The card names the call of the function.
- MariaDB, Atlas and sharded MongoDB have not been tried.
- With Python, `asyncpg`, `aiosqlite`, `mysql-connector-python`, MongoDB, SQLite in memory, gevent, eventlet and Celery workers are not supported. Python 3.12 to 3.14 have not been tried. Of the servers, only uvicorn and the ones of Flask and Django have.
- It works on your own machine only, on a page opened as `localhost` or `127.0.0.1`. Not behind a tunnel or in Codespaces.
- Form fields are not looked at. A computed value, such as a total, gets no history and no cause, only the line that shows it.
- On server rendered pages the match is often weak, and a single digit there gets no cause.
- Writes from before the tool started, or from outside your app, are not in the history.
- Next.js 15 runs `next dev` with webpack, where it may miss queries: use `next dev --turbopack`.
- The Edge runtime, Vite with HTTPS and servers in other languages than Node and Python do not work.
- A page whose Content-Security-Policy blocks the script gets none. The terminal says so. One that lets it in but forbids requests to the tool's port asks you once per start to confirm that this is your computer.
- Fast repeated clicks on a plus and minus control can be reported as a lost write.
- You need a mouse. The card does not take the keyboard focus.
- Turborepo passes only listed variables: add `NODE_OPTIONS`, `BUT_WHY_*` and, for Python, `PYTHONPATH` to `globalPassThroughEnv` (from its documentation, not tried).

The full list is in [docs/limits.md](docs/limits.md).

## Privacy

- Everything stays on your computer. There is no account, no cloud and no telemetry.
- The history is in memory only. It is gone when the command ends, and the oldest entries drop when it is full.
- The collector listens on `127.0.0.1`. The page script is only added to pages opened on the same machine.
- With Supabase in the page, the page tells the collector on your computer what it asked and the first rows that came back. The key and the session of the user stay in the page.
- The copied text holds the clicked value and its history, the label next to it, table and column names, the row id, file paths and request paths without query parameters. When a write failed, the database's error message goes in too.
- An AI that you connect with `but-why mcp` gets the same text without the step in which you read it first, and it can ask for your last action whenever it wants. Without that setup nothing is handed to it.
- For a value that stands in your code, that line of the code goes in. Secrets beside it are masked by their name or form, in Python not in every way of writing them ([limits](docs/limits.md#secrets-from-python)).
- When the text needs other rows, only their numbers, dates, true or false values and generated ids go in. Numbers of ten digits or more stay out.
- Values are masked by name. This covers columns named like passwords, tokens, API keys, secrets, hashes, one-time and recovery codes, session ids, cookies, card numbers and IBANs, also inside lists and JSON. It also covers the value beside such a name in a settings table with key and value columns, and keys in a well-known form, such as those of Stripe or GitHub.
- A secret under another name is not masked, so read the text before you paste it.
- Personal data is not masked. An e-mail address, a phone number or an identity number goes in when it is the value you click, the label, the id of the row, a part of the request path or quoted in an error message.
- With `NODE_ENV=production` it watches nothing. In Django it also switches off with `DEBUG = False` [[CHECK: fix round 1 of is/asgi]]. Flask and FastAPI have no such sign, so never put the command in front of a production server.

## Development

```sh
npm ci
npm run build
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
