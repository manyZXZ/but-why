# Contributing to But Why

A small app that shows a wrong source, a missed diagnosis or a changed behaviour is the most useful thing you can send.

## Report a problem

Open an issue with:

- the lines But Why wrote into your terminal (they start with `but-why:`),
- your Node version (for an app in Python its version too), operating system, framework and database library with their versions,
- what you clicked, what the card said and what you expected.

Read the copied text before you paste it into an issue. It can hold values and row ids from your database.

Two things count as serious bugs: your app behaves differently with the tool than without it, or a card points at the wrong cell with a strong match.

For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Set up

You need Node 22.15 or later and Google Chrome. The tests start their own Postgres, so you need neither Docker nor a database server. The tests for MySQL, MongoDB and Supabase are skipped unless you name an unpacked server; they start it themselves, on `127.0.0.1` and with a temporary folder:

- `BUT_WHY_MYSQL`: the folder of MySQL 8.4 that has `bin` in it
- `BUT_WHY_MONGO`: the folder with `mongod` of MongoDB 8
- `BUT_WHY_POSTGREST`: the folder with `postgrest` 16, for `npm run test:integration`

The tests for Python are skipped unless you name the programs of two versions, the newest and the oldest that the tool works on:

- `BUT_WHY_PYTHON`: Python 3.15, for example `C:\Python315\python.exe` or `/usr/bin/python3.15`
- `BUT_WHY_PYTHON_OLD`: Python 3.11

They make virtual environments of their own in the temporary folder of your system, under `but-why-fixtures/`, and `pip` downloads the packages into them. Nothing is installed into the Python you name.

- On Debian and Ubuntu, the Python of the system can make such an environment only with the package `python3-venv`, or `python3.15-venv` for a version beside it.
- If you name a MySQL server too, `pip` also gets mysqlclient. Where there is no ready build of it, as on Linux and macOS, it has to be compiled. That takes a C compiler, `pkg-config` and the header files of MySQL.

```sh
npm ci
npm run build
npm test
```

`npm run test:integration` also builds example apps with Next.js, Vite, SvelteKit, Nuxt, Astro and Express, and runs those with Flask, Django and FastAPI if you name the two versions of Python. It downloads about 3 GB into the temporary folder of your system, under `but-why-fixtures/`, and into `.cache/`.

To run a command on another Node version:

```sh
node scripts/with-node.mjs 22.15.0 npm test
```

To try the tool by hand on the shop shown in the README:

```sh
npm run build
node scripts/demo.mjs
```

## Change code

- Write the failing test first. Use real libraries, a real database and a real browser.
- The tool must not change what your app returns, throws or commits.
- Every text a user sees goes into `src/shared/text.ts`, in English and in Turkish.
- No text calls a source "certain".
- The Python side (`src/python`) uses only the standard library and runs on Python 3.11 and 3.15.
- The only runtime dependency is `libpg-query`, and nothing is loaded into the app's process from outside the app and the tool.
- For a larger change, open an issue first and describe the situation it solves.
