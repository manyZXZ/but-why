# Changelog

## Unreleased

New: Python. An app with Django, Flask or FastAPI gets the same card as one on Node.

- It starts the same way: `npx @dotgist/but-why python manage.py runserver`. Nothing is added to the project. Python 3.11 or later is needed, and Node 22.15 or later.
- It watches SQLite through `sqlite3`, Postgres through `psycopg` 3 and `psycopg2`, and MySQL through PyMySQL and mysqlclient, also under the Django ORM and SQLAlchemy.
- A front end on Node and a server in Python share one history. A value that stands in the code is looked for in `.py`, `.jinja` and `.j2` files too.
- Not supported: `asyncpg`, `aiosqlite`, `mysql-connector-python`, MongoDB, gevent, eventlet and Celery workers.
- On pages drawn by Django or Jinja templates a match is weak, also when it is right.
- It is not for production. In Django it switches off with `DEBUG = False`. Flask and FastAPI have no such sign: never put the command in front of a production server.
- With Python it has run on Windows only: on Linux and macOS it has not run there yet, and neither has the job in CI for Python 3.12 to 3.14. [What else does not work with Python](docs/limits.md#python), and what has not been tried, stands in the limits.

Also, for apps on Node too:

- A value that a request wrote, showed and did not save is no longer called a stale screen. The card says what the database holds.
- In a table whose key ignores upper and lower case, as is usual in MySQL, the card now names the write also when your app reads and writes the row in transactions. Before, it only said that the table had changed.
- More secrets are hidden: in JSON that a query puts together or takes apart, in a `CASE` (on Postgres only if it has a name with `AS`), and where JSON writes a letter as `\u015e`.
- Columns and JSON keys named `session_data` or `session_payload`, and keys such as `storageKey` in JSON, are hidden now.
- Every Python process that the command starts loads the tool, also in a project of Node, such as a helper script.

## 0.1.5 (2026-12-30)

A small update without new functions.

- Windows: a temporary folder that is written with a short name, such as `C:\Users\LONGNA~1\AppData\Local\Temp`, is recognised as the user's own.
- The tests now run on Linux and macOS too. [What that covers](docs/limits.md#where-it-runs) stands in the limits.

## 0.1.4 (2026-12-29)

New: Supabase in the page. An app that asks its database with `@supabase/supabase-js` from the browser gets cards too.

- The cell and the line of code that read it, who wrote it and from which button, and the value now.
- Lost writes: two buttons that read the same number and did not see each other.
- Saves that changed nothing although the app got no error, as when a permission rule (RLS) stops an update or a delete.
- A value that nobody was seen to write, after `rpc()`: the line that called the database function.
- The key and the session of the user stay in the page. A browser that has not shown that it runs on your computer sends no rows.
- What a database function was given counts too when secrets are hidden, such as the password in `rpc('sign_in', …)`.

Also:

- Lines of code are found at once on pages with one big script. Before, every place in it took some milliseconds.
- When a statement holds more secrets than the tool keeps, the text of its error is hidden as a whole.

## 0.1.3 (2026-12-29)

New: a value that did not come from a database has a card too.

- Written by hand: the file and the line, and where else the same number stands.
- Written differently in the code, as `1499` for `1.499 TL`: the line with the number and the line that puts it on the page.
- Computed: the line that puts it on the page and the name of the value to look for.
- React, Next.js, Svelte and Astro tell the line while you develop, Vue the file. On other pages the files of the project are searched.

Security, update from 0.1.2 or earlier:

- Behind a proxy or a port forward that does not say who the visitor is, anybody who could open the app could ask the tool about values from the database, without a login. `server.proxy` of Vite together with `--host` was enough. Now the tool answers only a browser that has shown that it runs on your computer. You notice nothing of it, except on a page whose Content-Security-Policy forbids requests to the tool's port: there you confirm it once per start.
- A question that another website sends through such a proxy is refused.
- `NODE_ENV` counts as production also with a space behind it, as `set NODE_ENV=production && …` leaves it on Windows, and in capital letters.
- On Windows the file with the tool's address no longer goes into a temporary folder outside your user folder. Elsewhere a link or a pipe in its place is not opened.
- A question of more than 32 MB is refused instead of kept in the app's memory.

Less that is secret goes onto the card and into the text for the AI:

- Secrets inside lists, JSON and binary data are hidden, such as recovery codes in an array or a password in a JSON column.
- More names are known, such as `passhash`, `otpcode` or `erisim_jetonu`, and more forms of keys, such as those of npm, SendGrid and Shopify, hashes of passwords and private keys.
- When a statement names a secret, its error message shows no value.
- A new token that the app has just written is hidden when the page shows it.
- Long numbers of other rows, such as phone numbers, stay out of the text also when the database stores them as numbers.

## 0.1.2 (2026-12-29)

- A logo, and a banner on top of the README. The tool itself is the same as in 0.1.0.

## 0.1.1 (2026-12-28)

- More keywords on npm, and a shorter README that says how to keep the tool in a project. The tool itself is the same as in 0.1.0.

## 0.1.0 (2026-12-28)

First version.

- `but-why <command>` watches the app you start with it. No code or configuration changes.
- Alt+click on a value shows its table, row and column, the line of code that wrote it and the history.
- Three diagnoses: not saved, stale screen, lost write.
- "Copy for AI" gives the evidence as text. With `but-why mcp` an AI asks for it by itself: the value clicked last, or what became of the last action.
- Postgres through `pg`, postgres.js, Drizzle and Prisma 5, 6 and 7. MySQL through `mysql2` and Drizzle. SQLite through `better-sqlite3` and Drizzle. MongoDB through `mongodb` and Mongoose.
- Next.js, SvelteKit, Nuxt, Astro, or a Node server with or without Vite. Pages with React 18 and 19, and pages without React.
- Card, page and terminal texts in English and Turkish.
