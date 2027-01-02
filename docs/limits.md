# Known limits

The short list is in the [README](../README.md#known-limits). This is the full one, for version 0.1.5.

## Where it runs

- On Linux and macOS only the automated tests have run, with Postgres, SQLite and Chrome, on macOS without the example apps. MySQL, MongoDB, Supabase and [Python](#python) have been tried on Windows only. Nobody has worked with the tool on Linux or macOS yet.
- Firefox and Safari have not been tried, and neither have pnpm, Yarn and Bun.
- Node 22.15 or later, without `--no-experimental-require-module`. On an older Node your app runs unwatched.
- Pages opened on your own machine only, as `localhost` or `127.0.0.1`. On Next.js 16, a page opened as `127.0.0.1` stays on "Loading…", with or without But Why. A page opened under a name from your hosts file, under your machine's network address or from an app in a container gets nothing. Neither does one on a phone, behind a tunnel, in Codespaces or in a VS Code tunnel opened in a browser. The terminal says so, once for each name.
- No script on a page whose Content-Security-Policy header blocks it, or blocks requests to the page's own server. The terminal says so.
- The tool answers only a browser that can reach its own port on `127.0.0.1`. If the policy of a page forbids that, as with the default settings of Helmet, the card asks you to confirm once in a new tab, again after every start of But Why. That works at `localhost` and `127.0.0.1`, not at `[::1]`. If your app runs on another computer and only its own port is forwarded to yours, the tool does not answer.
- No answers on a page with such a policy in a `<meta>` tag. The card says so.
- No answers on a page opened through another server that changes the `Host` header. The card names the address that works.
- No script on a page that your app's service worker requests in its own way instead of with `fetch(event.request)`.
- A service worker that answers pages from its cache first keeps them with the script of But Why. Without But Why, such a page asks for a script that is not there. Clear the site's data then.
- If your app's service worker uses `fetch(event.request)` for frames too, a frame with `sandbox="allow-same-origin"` and without `allow-scripts` writes one error into the console: the browser blocks the script of But Why there.
- A page in UTF-16 gets no script. But a server on Node adds one if the `Content-Type` does not name UTF-16, and then the browser shows the source of the page instead of the page. Save such a file as UTF-8.
- With webpack, `next dev` may miss queries. It is what `next dev` does by default in Next.js 15: run `next dev --turbopack`.
- Turborepo gives a task only the variables listed in `turbo.json`. Add `NODE_OPTIONS`, `BUT_WHY_*` and, for Python, `PYTHONPATH` to `globalPassThroughEnv`. This comes from its documentation and has not been tried.
- With `node --permission`, when only your project may be read, your app does not start: Node may not read the tool's module.
- Not supported: the Edge runtime, HTTPS and HTTP/2 servers, servers in other languages than Node and Python, production.
- With your front end and your server in two terminals and But Why in front of the server only, the terminal does not say so when a Next.js server calls the API with its own `fetch`.
- Commands in two terminals share the history of the one that was started first. When that one ends, the history is gone for the others too, and the pages of their apps need a reload. Until then a card there can be wrong, for example when it says that But Why was started after the page was opened, or that it has not seen the app use a database library.
- Next.js 16.5.3 is the version tested, with Turbopack. Mongoose is watched there as Next.js runs it by default, outside of its bundles, and in a development bundle of its own.

## Databases and libraries

- Redis, `@supabase/supabase-js` on a server, Neon through `@neondatabase/serverless`, SQL Server and Oracle are not watched.
- A database at Supabase or Neon that the app reaches through `pg` or postgres.js should work like any Postgres. Neither has been tried.
- Not watched either: `node:sqlite`, `bun:sqlite`, the npm package `sqlite3` (the one of Python is watched), libSQL (Turso), `mariadb`, `mysql` (the older package) and `pg.native`.

### Supabase in the page

- Tested with `@supabase/supabase-js` 2.121.0 in Chrome, with PostgREST 16.8. A project at supabase.com, realtime, storage and a login have not been tried. Neither have Firefox and Safari, where the browser says less about who sent a request.
- What `from()` reads and writes is watched. A value that came from `rpc()`, realtime, storage, an edge function or the login has no cell.
- What a database function or a trigger wrote is not seen. If a value changed and `rpc()` was called before, the card names that line and says that it does not know what the function wrote.
- What other people wrote, or another app, is not seen. The card shows the value now and says that it did not see the change.
- The row is known by a column called `id` that the page has asked for or filtered by. With another primary key, or without `id` in `select()`, the match is weak and there is no history.
- The table of related rows is known when `select()` names it, as in `orders(total)` or `last:orders(total)`. When it names a foreign key column instead, as in `owner_id(name)`, it is not. A foreign key column with a name like a table's, as in `owner(name)`, is taken for a table.
- The first 200 rows of an answer are kept.
- An update that changed nothing gets "Most likely a permission rule (RLS)" only if it names the row by `id` alone and the page has seen that row before. Otherwise the card names both reasons: no such row, or a rule. The database does not say whether a rule was the reason.
- After a `delete()` that names its row by `id` and does not ask for it back, the page asks once whether the row is still there. If its user may delete but not read, the browser's console shows that refused request.
- The value now comes from the page too, with the rights of its user. A row that a rule hides looks like one that is gone, so the card names both.
- When the app saves and leaves the page at once, the write is known, but its line may be missing. If it was the first thing that the page asked its database, and the page leaves before the tool has answered it, the write is not known: until then the page sends no rows.
- Which requests belong to one call of a function is worked out from the stack. Several calls of the same function at the same moment can be swapped.
- Next.js with webpack tells no lines: start it with `next dev --turbopack`.
- A client with a `fetch` of its own that sends a `Request` object: its writes are not seen.

### Postgres with `pg`, Drizzle and Prisma

- Tested with `pg` 8.23.1 and `drizzle-orm` 0.45.4.
- Prisma 7: only with `@prisma/adapter-pg`. Other adapters are not watched.
- Prisma 6 with an adapter has not been tested.
- Prisma 5 with an adapter, or an adapter wrapped in another: no current value.
- Raw SQL in Prisma 5 and 6 (`$queryRaw`) has no known table.
- The same raw SQL with the same parameters, in several transactions at the same moment, can be swapped between them.
- A Prisma query made in one request and awaited in another belongs to the second.
- Prisma on MySQL, SQLite, MongoDB or another database than Postgres is not watched.

### postgres.js

- If a callback of a `cursor` throws, the stack of the error can have a line of the tool in it (postgres.js 3), or another column number in a minified bundle (4).
- From 3.3. An older one is named in the terminal as not watched.
- COPY streams, `describe()` and `subscribe` are not reported. The values of `.raw()` are not told.
- A cursor that is left early has no row count.
- With a `transform.row` of your own, only values under the column's own name are known.
- A date for a `timestamptz` column in a zone that only Postgres knows is left out.
- Version 3: a renamed column is known by its new name only, and a query that fails before it is sent is not reported.
- A value for a type with a serializer of your own is not told if only Postgres knows that type.
- A date parser of your own runs once more for each `timestamp` value.
- Unix sockets and a real PGlite have not been tried.

### SQLite with `better-sqlite3`

- Tested with `better-sqlite3` 13.2.0 and 12.11.1. Of 11 only the JavaScript was tried, on the binary of 13.
- The tool costs about 8 µs per statement, and up to 25 µs while other things run.
- Databases attached on a connection with `verbose` are not known. For a database in memory that was opened with `verbose`, no values can be shown.
- For a database in memory, the current value can only be read while no transaction is open.
- Temporary tables of a file database are not known. One with the name of a real table is taken for that table.
- Empty `-wal` and `-shm` files can stay beside a WAL database when the tool asks for a value after the app has closed it. SQLite removes them the next time the file is opened and closed.
- `exec` is one entry, and the rows it changed are not known.
- An iterator that is never finished is not reported.
- A number written into a TEXT column is not told, because SQLite can store 5 as `5.0`.
- A cell cannot be read if it needs a collation or an extension that only the app's connection has.
- What comes through a view or a UNION is not tied to a row or a cell.
- `get()` on a write with RETURNING does not tell how many rows changed, unless the statement names one row.
- A primary key with a collation other than BINARY or NOCASE is not used to name a row. With NOCASE it is used for texts that nobody writes in other letters, like a UUID, and for a row that was met before in the same letters.
- `UPDATE OR …`, and several `DO UPDATE` clauses in one INSERT, only say that the table may have changed. `ON CONFLICT REPLACE` inside CREATE TABLE is not seen.
- Relational queries of Drizzle leave out json, custom and blob columns. A Drizzle boolean shown as `false` can be any number other than 1.
- An error that the app does not catch: Node prints a file and line of the tool above the stack. The stack itself is right. The stack of an error inside a function that SQL calls (`db.function`) has one line of the tool.
- A database file that is replaced while the app has it open was not tried on macOS and Linux.
- In a key column without a type, the rows `5` and `'5'` count as one.

### MySQL with `mysql2`

- The modes PIPES_AS_CONCAT and NO_AUTO_VALUE_ON_ZERO are not known to the tool. With ANSI_QUOTES, NO_BACKSLASH_ESCAPES or without a strict mode, a written value is only told once the row is read again.
- In a column that ignores case, which is the default, a row that only WHERE names is known if the text has no letters, looks made by a program (UUID, CUID, Nano ID), or is the primary key of a row that was read or written before in the same letters and cannot have gone since. A row that something outside the app deleted and made anew goes unnoticed until the app reads it. So can one that is deleted and made anew in other letters, or by a function that a `select` calls. The card then names the wrong row. Otherwise the write counts for the table, not for the row.
- A date given as a text with its own offset is not told until the row is read again.
- What an INSERT IGNORE wrote is not told when MySQL warns about it, because it may have changed a value on the way in.
- Where the character set of the connection lacks letters (`utf8` lacks emoji, `latin1` lacks ş), a value with a `?` is not taken for the stored one.
- A `typeCast` of the app that changes a value (2.50 to 250) is told as the stored value.
- A query that ran into the `timeout` of `mysql2` counts as failed, although the server may have done it. A COMMIT cut off by a lost connection counts as rolled back.
- A statement with a version comment above 5.7 (`/*!80000 … */`), or MariaDB's `/*M! … */`, is not read.
- An UPDATE or DELETE of several tables is told per table without a count. TRUNCATE, LOAD DATA, CALL and UPDATE IGNORE only say that the table, or some table, may have changed.
- Tested with `mysql2` 3.27.0 on MySQL 8.4.6 for Windows. The code of seven versions from 3.9.0 on was compared. MariaDB has not been tried.
- A user without the TRIGGER right does not see the triggers of a table, and neither does the tool.
- Settings of a connection made inside a procedure, by `init_connect` or by a `SET_VAR` hint are not noticed.
- What is written into a FLOAT(M,D) or a two-digit YEAR column is not told, and neither is a whole number beyond 2^53 given as a JavaScript number.
- Columns that come out of a subquery in FROM or out of WITH are not tied to a row.
- Two servers that copy each other count as two databases.
- An app that hands `mysql2` a socket it opened itself gets no current values.
- Relational queries of Drizzle leave out json, binary and custom columns.

### MongoDB and Mongoose

- `mongodb` from 6.12 and Mongoose from 8.10. An older one is named in the terminal as not watched.
- Tried on MongoDB 8 as one server and as a replica set of one. Atlas, `mongodb+srv`, sharded clusters and sets of several servers have not been tried.
- A write that does not name the `_id` is tied to its document only through a unique index over all fields it names. Until Mongoose has made that index, the write counts for the collection.
- Without a replica set, a delete by such a key does not name its document.
- A document made in the same transaction is not found by its unique key.
- Events after a write that is found by a unique key wait for the answer of the server, at most 2 s. On a distant server with many writes, some documents stay unknown.
- If only a `name` stands beside a value that the schema fills in because the document lacks the field, another document with this value can be named, as a weak match.
- Up to 200 documents of a cursor and 200 writes of one command are looked at.
- A write with `w: 0` has no counts.
- Encrypted fields are not shown. With client-side encryption, a proxy or OIDC there are no current values.
- A view is not recognised as one. A document whose `_id` is an object has no history.
- An element of a list is only followed if it has an `_id` of its own. A number in a path, as in `items.0.price`, names an element only if the same request had read the list.
- For `$` on a list nobody has read, `$[]`, `$slice`, `$sort`, conditions in `$pull` and updates written as a pipeline, the card says that a write was seen but not what it left.
- A value out of an aggregation has no source.
- Validation errors inside a Mongoose `bulkWrite` are not told.
- "Overwrote a write from outside a request", such as an event of a bot, is only said for MongoDB.

## Python

With Flask and SQLite, read [Starting the app](#starting-the-app), [What the card shows](#what-the-card-shows), [Times and numbers](#times-and-numbers), [Writes and transactions](#writes-and-transactions) and [SQLite with `sqlite3`](#sqlite-with-sqlite3). With Django and Postgres, read [Postgres with `psycopg`](#postgres-with-psycopg-and-psycopg2) in place of the last one, and [Commands beside the server](#commands-beside-the-server).

[Where it runs](#where-it-runs) and the parts behind this one hold for Python too. The parts on databases above are about libraries of Node. Of them these hold here as well: what is said for SQLite of the collation of a key, and for MySQL of modes, of columns that ignore case and of the TRIGGER right.

### Versions and systems

- You need Python 3.11 or later. An older one runs your app unwatched, and the terminal says so. Tried only with a newer one that gave itself out as 3.10.
- Node 22.15 or later has to be on your computer, also when your app uses nothing else of Node.
- Seen in Chrome on Windows with SQLite: Flask 3.1.3, also with SQLAlchemy 2.1.10, FastAPI 0.170.9 and Django 6.1.4 on Python 3.15.3, and Django 5.2.19 on Python 3.11.18. Each of the three also behind React in Vite.
- Not supported: `asyncpg`, `aiosqlite`, `mysql-connector-python`, MongoDB, uWSGI, mod_wsgi, Jupyter, Celery workers, gevent and eventlet. With the last two the tool switches itself off and the terminal says so (tried with stand-ins for them).
- Not tried: Linux and macOS, `os.fork()`, `multiprocessing` and a database connection used across a fork there, Alpine Linux, MariaDB, Python 3.12 to 3.14, the free-threaded build, PyPy, SQLModel, the servers gunicorn, hypercorn, daphne, granian and waitress, WebSocket, and library versions other than the ones named here, also older ones.
- Automated tests of the Python part are written for Linux, with `os.fork()`, for macOS and for Python 3.12 to 3.14. They have not run there yet.
- FastAPI was tried with plain `uvicorn`. What `fastapi[standard]` or `uvicorn[standard]` adds to it (`httptools`, `watchfiles`, `websockets`) was not.

### Starting the app

- Django is watched only with `DEBUG = True`. With `DEBUG = False` the tool switches off, also in a command such as `manage.py shell`, and the terminal says so.
- So it does in a Flask app that borrows a part of Django with `settings.configure(...)` and without `DEBUG=True`.
- Flask and FastAPI have no such sign: there only `NODE_ENV=production` keeps the tool out. So never put the command in front of a production server.
- Not tried: `fastapi dev`, `uv run`, `poetry run`, the `py` launcher of Windows and the Run button of an editor.
- If the terminal says that it has not seen a Python server, look for `-I`, `-E` or `-S` behind `python`, or for a script that clears or replaces `PYTHONPATH`, through which the tool comes in.
- If the first page uses no database, the terminal says after 4 s that it has not seen a library yet. It names the library once your app uses it.
- On Windows, `uvicorn --reload` ends its old server with a Ctrl+C that goes to its whole console, with and without But Why. If one command starts both Vite and uvicorn there, the first save of a Python file ends both. Start them in two terminals, each with the tool, or uvicorn without `--reload`. `flask --debug` and `runserver` do not do this.
- "Will watch" names only the packages in a `requirements*.txt` or `pyproject.toml` of the folder you start in or one above it. Those of a folder below, such as `backend/`, are watched all the same.
- If a file or a package beside the file you start, or in another folder that Python searches, is named like a module of Python that the tool needs, such as `calendar.py`, `csv.py` or `decimal.py`, the tool switches itself off and the terminal names the file. Your app runs as without it. Rename it to use But Why. A file inside a package of yours, such as `shop/email.py`, does no harm. With an installed command such as `flask run` or `uvicorn`, a file in the folder where you start it counts too.
- If your app puts an import hook of its own in front of all others in `sys.meta_path`, and that hook loads the database library, the tool sees no query. The card then says that it has not seen a database library.

### What the card shows

- On a page drawn by Django or Jinja templates a match is weak, also when it is right. A strong one needs React, or JSON with a single record.
- With an ORM the card names the line that made the ORM run the query. If a template runs it while it is drawn, that is the line that calls `render`.
- Django's generic views, such as `ListView` or `UpdateView`, run their queries in Django's own code. The card then names the request, but no line. This also holds behind a middleware or a decorator of your own: a line that only hands the request on is not named. There are two exceptions. A decorator of your own around a view of a library that is a plain function, such as the admin or a DRF viewset, is still named as the line. And a middleware of your own that is written as a pure ASGI or WSGI callable can be named, if a middleware of a library inside it queries by itself.
- If a function of yours runs the queries of others, as in `run("select ...")`, the card names the line that asked. It can take the line of the function if the same query stands there too, or if the function adds its own text to it or puts it together.
- At most three calls are shown.
- A query in a thread that your app has started itself counts as outside a request. The card can show its line, but not the request or the click.
- What your Python app asks another server on your computer is not tied to the click.
- Only rows that your app fetches are known. If it leaves some unread, the number of rows stays open.
- A value that a converter or a class of your own has made is not told, so its card has no source. With `sqlite3`, numbers, dates and true or false are told all the same if they stand like that in the table, and with `psycopg` 3 a value that is the same as in the table.
- A parameter that an adapter of your own turns into SQL is not told either. The write is known then, but not what it wrote.

### Times and numbers

- A time on the page is compared in the time zone of your computer. In Django it is also compared in the one of `TIME_ZONE`. If the two fit different cells, the card says "More than one cell holds this value". After a change of `TIME_ZONE`, start the command again: until then the old zone counts too.
- Flask and FastAPI have no such setting. A time that they show in another zone is not found, or the card names a row whose local time reads the same. So it is with `timezone.activate()` in Django.
- A time without a date, such as "6 p.m.", is not found.
- A decimal that the page rounds to two or more places is found if its column is declared `decimal` or `numeric`, and the card says so. It does not light up on the page. In a `real` or `float` column it is not found. The card then lists the number that was read.

### Writes and transactions

- The drivers of Python begin a transaction by themselves. If your code forgets `commit()`, the write is taken back when the connection closes. The card does not say so. If the page shows the new value, the card names no writer and says what the database holds, for example "Current value: 50."
- The last action does say that a write was rolled back, but only for a change sent with `fetch`, not for a form, and only if the same request saved nothing else, such as a line in a log table.
- A write that a background task makes after the answer is named with its request and its line, but the card does not say what the value is now.
- `executemany` is told as one entry for each set of values, up to 200. The driver only says how many rows all sets have changed together. If that is one for each set, and each set names the whole primary key or adds one row, the card names the write. Otherwise it does not know which set changed something, and none of them is called "Not saved".

### Commands beside the server

- Put the tool in front of a command such as `python manage.py migrate` or a script of your own too. While your server runs with it, the card names what the command wrote.
- Until the server has answered about the same database, the card says "Some writes are still unread: your app has not told me yet what they changed."
- With Postgres and MySQL, that sentence stays if the command used a database that the server does not use, such as one for tests, or the same one under another name, such as `localhost` in one and `127.0.0.1` in the other. With SQLite, the first card after a command on another file says "Looking for the source." for about 4 s.
- A command without a server beside it has no card, and its history ends with it.
- If the database is made anew, or a column renamed, before the server starts, the card can name the old command for a value that it did not write.

### SQLite with `sqlite3`

- A database in memory (`:memory:`) is not watched, and neither is an SQLite older than 3.37. The terminal says so. Tested with SQLite 3.55.0, which both Pythons brought along.
- `sqlite3` tells only the name of a column, not its table, so the tool reads the table out of your query. Where the text leaves more than one answer open, the card says that it does not know the table: a subquery in FROM, WITH, UNION, a table function, a column shared through USING or NATURAL, and the same table twice without an alias.
- With the same table joined twice under two names, the card knows the table and the column, but not the row.
- Views, tables of a database joined with `ATTACH`, and `rowid` in a table with another key have no source.
- `executescript` is one entry, and the rows it changed are not known. If a script with its own transaction fails, or is saved only in part, the tool does not always know what was saved. Where it does not know, it does not show the script. If you set `autocommit` yourself (Python 3.12 or later), a write that was still open before the script is then sometimes not shown either. A script that fails can also be shown as a write, next to its error, although nothing of it was saved.
- If your code changes rows while it still goes through the result of a query on the same connection, the card can take the order of the two the wrong way round.
- Of a worker that loops on one connection with `isolation_level=None`, the card can say "I did not see who wrote it" about its own write.
- While the tool reads a value or the tables, mostly for under 1 ms and at worst for 2.5 s, it has your file open to read. If your app deletes or moves the file with Python's own functions, the tool lets go of it first. On Windows another program can be refused in that moment, also one that your app starts, such as `del` or `git`.
- A write waits for that reading if its connection has a `timeout` of 4 s or more, as `sqlite3` gives it by itself. With a shorter one the tool lets go first, but only in the process that writes. So if several processes use one file with a short `timeout`, above all 0, a write can fail with "database is locked".
- The tool lets go only of the file that a connection was opened with. A write to a file joined with `ATTACH` can fail with "database is locked" if the `timeout` is under 4 s and your app also opens that file by itself. A change of its `journal_mode` can then fail with the usual `timeout` of 5 s too.
- With `journal_mode = persist` and a `timeout` of 0, a write can in rare cases be refused while the tool reads.
- If your app writes in transactions without a pause and has a `timeout` under 4 s, a value that takes long to read comes only when the app pauses. Until then the card may lack the current value.
- With a write-ahead log (`journal_mode = wal`), a script that ends without `close()` can leave `-wal` and `-shm` files. SQLite removes them the next time the file is opened and closed. If your app drops a connection without `close()` just while the tool reads the file, the last writes stay in the `-wal` file. Nothing is lost, and the next connection of your app writes them into the file. If you copy or move the file before that, take the `-wal` file with it.
- The tool adds less than 0.1 ms to a small query, and about 0.8 ms to one that reads 100 rows of 12 columns.

### Postgres with `psycopg` and `psycopg2`

- Seen in Chrome, on Python 3.15.3: Flask with SQLAlchemy 2.1.10 and `psycopg2` 2.9.13, FastAPI with SQLAlchemy and `psycopg` 3.3.11, and Django 6.1.4 with `psycopg`.
- Rows that come piece by piece from the server are not watched: cursors with a name, `.iterator()` of Django, `stream_results` of SQLAlchemy and `cursor.stream`. Neither are COPY, statements and savepoints in a pipeline, and the rows of `executemany(returning=True)`. All of them work as without the tool.
- Connections of `psycopg2` that are `async`, or that a function of yours makes as `connection_factory`, are not watched.
- If several threads use one connection of `psycopg2` at the same time, the tool often cannot know whether a write was saved. Then it does not name that write.
- Intervals, ranges and members of an enum that you have registered with `psycopg` have no value on the card. Neither have the columns for which you have registered a converter with `psycopg2`, as in the recipe that turns `numeric` into a float.
- The tool adds about 0.6 ms to a query that reads 100 rows of 12 columns.

### MySQL with PyMySQL and mysqlclient

- Seen in Chrome, on Python 3.15.3 and MySQL 8.4.10: Flask with PyMySQL 1.2.4 and Django 6.1.4 with mysqlclient 2.3.2. Django over PyMySQL (`install_as_MySQLdb`) and SQLAlchemy have run on MySQL too, but not in a browser.
- mysqlclient tells only the names of columns, as `sqlite3` does, with the same limits. A view counts there as the source itself, not the table behind it.
- Rows read through `SSCursor`, or through `query()` of the connection itself, are not told. Writes sent through an `SSCursor` are.
- If the connection uses an older character set, such as `latin1` or `latin5`, a text that your app writes with a letter outside ASCII, such as `ç`, is "value not seen" on the card.
- `CALL`, and several statements in one text, are one entry. With mysqlclient and autocommit, a write after a `CALL` is not named until the next transaction begins or ends.
- A table without transactions (MyISAM, MEMORY) keeps a write also when the connection closes without a commit. The card then says that it was rolled back, which is wrong.
- mysqlclient gives a date of zeros as `None`. In a result with several rows, the card shows NULL for it if the column can be NULL.
- The tool adds about 0.2 ms to a small query, about 0.9 ms to one that reads 100 rows of 12 columns, and up to 3.5 ms if each of them holds a JSON document.

### Secrets from Python

Read the text before you paste it, as always. These can show:

- A secret on the same line of a `.py` file as the value you click, if the line does not simply give it to its name. Hidden are `password = "..."`, `password="..."` in a call, `"password": "..."`, `os.getenv("API_KEY", "...")` and `set_password("...")`. Not hidden are `login("admin", "...")`, `jwt.encode(data, "...")`, `if token == "..."`, a secret in the text of a query, and one under a name that the tool does not know, such as `pw2` or `Passwort`.
- A secret under a harmless name inside a JSON value, a list or a text over 100,000 characters.
- A secret in a column that the tool could not place, if it is a number or comes through the `*` of a UNION.
- A secret given for a `%s` that stands inside quotes or a comment. Such a query can have no source either. Write `%s` without quotes around it, as the drivers ask for.
- Stored sessions and caches with a harmless name, such as `sessions.data`, `session.sess` and `django_cache_table.value`. `session_data` of Django is hidden.

Nor is a secret recognised that a query takes out of its column in one of these ways, or that your app changes:

- An expression that also counts something, such as `length(name) || password`.
- A secret that only FROM or WHERE names, such as `json_each(users.secret_answers)` with `e.value`, or `json_tree(...) where key = 'password'`.
- JSON that is taken out under a path given as a parameter. It is judged by the names inside it: of `config -> ?` with `security`, a field called `answer` is shown.
- A number, such as a PIN, that the query works out or renames in a query inside of it.
- Changed by your app: hex with `:`, base32, Base64 for addresses, or only the first letters (`key[:14]`).
- With `detect_types=sqlite3.PARSE_COLNAMES`, a secret out of a list in JSON without `AS`, such as `json_extract(config, '$.list[0].password')`.

The other way round, a harmless value can show dots:

- when the same query calls a secret by its name. If that query fails, its error message hides the name of a wrong column too.
- in a line of code, behind `key:` or `password:` in a text, and in a list called `tokens` or `auth`.
- in JSON under `storageKey`, `primaryKey`, `translationKey`, `s3Key` or `fileKey`.

### Servers and pages

- A page that gets the script always comes whole and with `Cache-Control: no-store`. Where your app would say with an `ETag` that it has not changed (304), it comes with 200.
- A request that names its sender, as a proxy on your own computer does with `X-Forwarded-For`, gets no script and no answers in three cases: with `uvicorn --no-proxy-headers`, with another ASGI server, and in a Flask app or another WSGI app that runs on uvicorn or imports it. The terminal does not say why. The same holds for a web server on a Unix socket, as with `uvicorn --uds` (not tried).
- If middleware of your own writes another sender into a request, the page of a visitor from another computer can get the script. It gets no answers: those need a key that only a browser on your computer can get.
- Under a server other than uvicorn, Flask's and Django's own, the log also has a line for each request of the tool, for paths under `/__but-why/`.

### Rare cases

- **Tracebacks.** The traceback of an error, and a call stack in your log, can show a few lines of the tool. Most of them have `importlib._bootstrap` in the name of their file. The error itself is the one of your app.
- **Pages.** One in UTF-16 gets no script. If the first piece of a streamed Flask page is empty, the head goes out with the next piece, and an error right after it becomes a page with status 500.
- **Start.** If one of several processes of a command is switched off, the terminal may not name the library of another that has no framework, such as a worker. It is watched all the same. A `;` in the path of the tool's folder on Windows, or a `:` elsewhere, keeps the tool out of Python. The terminal says so.
- **Names of files.** A few modules of Python are loaded before your app starts. If your app has a file of the same name, it gets the one of Python and can fail, as with "module 'json' has no attribute ...". In a script without a framework these are, among others, `json`, `types`, `enum`, `operator`, `collections`, `socket` and `threading`. With Flask it is only `select` on Python 3.11. The same can happen with a file in a folder that your app adds to `sys.path` only after it has loaded a library such as `sqlite3`.
- **End.** A process that is killed or ends with `os._exit()` does not tell its last queries. Neither is anything told that happens while Python itself ends, such as the rollback of a transaction that nobody committed. After a Ctrl+C that your app survives, that process may tell nothing more.
- **Exit code.** After Ctrl+C on an app that `npm` has started, it can be 130 in place of 1.
- **Deep recursion.** A query within a few calls of Python's recursion limit fails a little earlier with the tool than without it.
- **What your app can see.** In a WSGI app, such as one of Flask or Django, the `environ` of a request holds one key of the tool, `but_why.sender`. The debug page of Django lists the `BUT_WHY_*` settings of the environment, with the token masked by Django.
- **Lines.** There is none for a library's coroutine run with `asyncio.run` in a view that is not `async`, for `asyncio.wait_for` on Python 3.11, and for code that is changed while it is loaded, as pytest does.
- **Changed tables.** A `RENAME TABLE` goes unnoticed at first. Until the tables are read again, `SELECT *` has no source.
- **SQLite.** Not seen: `blobopen`, `backup` into a watched file and `deserialize`. Two savepoints with the same name can be confused. A file that does not answer holds up the value now for up to 22 s. On Linux and macOS, a connection whose file is deleted or replaced is not watched any more (not tried).
- **Postgres.** With tables that inherit from each other, the card can name a write of an `executemany` on the parent that changed nothing (not tried).
- **MySQL.** With `innodb_rollback_on_timeout=ON`, a write can be told as saved although the server took it back. After a stored procedure that makes a temporary table, its rows can be taken for those of the real table with that name. After one that sets the time zone, the current value of a `timestamp` can come out in another zone. A `TIME` below zero or above 24 hours has no value on the card. A length of time that your code works out, such as `8:30:00`, can be taken for a `TIME` column that holds 08:30:00, as a weak match, and called a stale screen once that column changes.
- **Values in the code.** Comments and docstrings are not searched. An f-string with the same three quotes inside it hides the rest of its file (Python 3.12 and later).

## What is seen of a write

- Writes from before the tool started, or from outside your app, are not seen.
- What a trigger or a cascade writes into other rows or tables is not seen.
- A write like `stock = GREATEST(stock - 1, 0)`, or one to a table with a trigger, does not tell what it left. If somebody changes the value from outside before your app reads it again, the card names that write as the writer. For a plain `stock = stock - 1` this happens only if the tool does not know the value from before.
- When the tool cannot keep up with your app, it drops rows: if a newer write of the same value is among them, the card names the older writer.
- Reads outside a request are dropped then without a hint.
- A script that calls `process.exit()` right after its first write never shows that write.
- With Prisma 5 and 6 a finished script can stay up to 2 s (first query unanswered) or 5 s (server silent at login).
- With many databases, an app that has finished can end up to a second later.
- Prisma 5 and 6: nothing is shown of a client when `DATABASE_URL` changes between `new PrismaClient()` and its first query. The terminal says so.
- Prisma 5 and 6: if the variable points elsewhere right after `new PrismaClient()` or after `$disconnect` and is back before the next query, nobody notices, and values can be shown from the wrong database.
- Nothing is shown of a database on PGlite, such as the one `prisma dev` starts: a second connection can make queries of your app fail there. The terminal says so.
- A database that does not answer the tool is asked five times, then not again until your app has a new connection to it.
- The tool has at most three connections of its own in a process, plus those a silent database never answers: Prisma 5 and 6 cannot close them.
- With Prisma 5 and 6, a database that let the tool in and left five questions unanswered is asked at most once every two minutes. Until then its cards say that it did not answer. If it was silent from the start of your app, its values can have no source for up to three minutes after it wakes up.
- A function of the database that writes (`select f()`, `do f()`) leaves no trace.
- A change of a foreign key by `connect`, `disconnect` or `connectOrCreate` is not tied to its column.
- With Prisma, a many-to-many relation with a name of its own says "maybe" for both rows. Connecting a one-to-one from the child's side does not name the child that loses its parent. A relation that points at a unique column other than the key can name the wrong foreign key as "maybe".
- A row whose primary key changes counts as a new row.
- If a trigger rewrites or replaces the primary key and the query does not return it, the write can be shown for the key in the query.
- A trigger that turns a delete into a soft delete: of several rows, or with another column, the write only shows as 0 rows changed.
- After an `UPDATE` that changes the key of a row without naming the old one in `WHERE`, every row of the table can say a write to the table was seen.
- A column with `@updatedAt` is only ever "maybe written by".
- `money` and `timetz` values through Prisma are not followed.
- Two `timestamptz` keys less than 1 ms apart count as one row.
- A partition used under its own name counts as another table.
- A `search_path` changed inside a function or a `do` block, by `set role`, through `pg_settings`, or under a name that the query puts together, is not noticed. The card can then mean a table of the same name in another schema.
- After `set search_path`, a table name without a schema may stay unknown.
- A query sent through more than three functions of your own, or through one that builds it without SQL text and that has sent nothing else yet, can show the line of that function instead of the one that asked for it.

## Which cell a value is

- In a list that a server component renders, React leaves rows out of what it tells in development, from the seventh to the fourteenth. There the row is told by its own texts, as a weak match at best. If more than eight cells fit, none is offered.
- A strong match can be wrong: a number the page or the server made up can equal a stored one, such as 12 things in the cart and 12 in stock, or a row number such as `{i + 1}` in a sorted list.
- A shortened number such as `57.3K` fits every value that rounds to it. The match is weak unless a React component holds the full value.
- `3B` is a billion in English and a thousand in Turkish. Where the browser and the page have such different languages, it is matched to no number.
- In a list whose ids run 1 to n: a list made on the server offers the rows to choose from. One sorted in the browser that shows no name can give a strong match that is wrong.
- `order.total` shown inside a line whose own `total` is equal can be matched to the line.
- A value that the server has pushed through Server-Sent Events gives a weak match. The card can say that it may have come from a cache. WebSocket has not been tried.
- A value in something with an `id` or a React key that is no row's, such as `<section key="wallet">`, gives a weak match too. So does a single digit that was copied out of its record, as in `setStock(product.stock)`.
- A count that equals two ids, such as 2 beside product 2 and player 2, offers the two ids and does not say that it may be a count. A count of 1 can be given to a true or false column.
- An amount with two decimals is also compared as cents: 0.80 can be given to a price of 80.00.
- An order number shown alone, as in "Order 40 created" when the answer holds only `orderId`, can be weakly matched to another cell that holds 40, such as a stock.
- A sentence that starts or ends with a number, such as "30 days left to pay", can be weakly matched to a cell of a page you opened before. The card then says that it may have come from a cache.
- So can a value that the server has worked out, if an equal one stood in a cell of a page that was opened before.
- A value that stands only in the browser, as after an update that the server refused, can be given to another row that holds it, as a weak match.
- An answer over 2 MB is not read, nor is one that takes more than a second to come in once it has started. Once the answers of a page pass 20 MB together, the oldest are let go. In these cases a match is weak unless a React component holds the whole record.
- Only the newest 300 requests of a page are kept. Once an answer is gone that no newer request asked for again, the same holds: weak without the whole record.
- Without the primary key in the result or the condition: table and column only, no history.
- Only the first 200 rows of a list are looked at.
- Once the history is full, `/orders?page=2` can stand in for `/orders?page=1`: a value may be matched to a row that only the other page shows.
- JSON, arrays, composite types, binary data, intervals and texts over 2,000 characters are not compared. The card can give a value out of them to another cell, or to a line of the code, that holds the same one.
- Dates are read in the languages of the browser. A page that fixes another format may not be matched.
- `timestamptz` before about 1910 on Prisma 7, and `inet` networks on Prisma 5 and 6, can look wrong.
- On a page without React a match is usually weak. A value in a list is matched by the words in its row. Two equal values in the same row stay a list to choose from. So do rows without words, rows with the same name, names that are shown shortened or changed, and grids without an element around each row.
- On such a page, rows of a table with `rowspan` and of a `<dl>` have no name. A row that mentions the name of another row can be taken for it, as a weak match. A single digit in a list never gets a cause.
- On such a page a row is only named by columns of its own table: a stock from a joined table without a name is not.
- SvelteKit data that is streamed in parts, and the actions of Astro, are not read as evidence.
- With about 100,000 objects on a page, a press of Alt takes close to a second and every match is weak. Without React it takes 0.3 seconds at 50,000 texts and 1.7 at 200,000, and above 80,000 no rows are named.

## A value that stands in the code

- The files are searched when you click, on your computer: HTML, templates, Vue, Svelte, Astro, JavaScript, TypeScript and JSON, in an app on Python also `.py`, `.jinja` and `.j2`. Not `node_modules`, virtual environments of Python and built files, not files over 500 KB, and no more than 4,000 files or 2.5 s. Then the card says that it did not read all of them.
- Languages other than those, such as PHP, are not read.
- React, Next.js and Svelte tell the line of an element, Vue only its file, Astro the line but not which page gave a component its value. Where the project alone decides, the card says "possible match".
- A number that several files hold, and that comes through a list, a store or a request, is a possible match only. All places are named, up to six.
- The calculation itself is not looked for. The card names the line that shows its result.
- A sum or a count that a query has worked out can be taken for an equal number in the code, as a possible match.
- A number that is only a part of a longer text in the code, such as the middle of a phone number, is not found. The card then says that it is not in the code, which is wrong.
- If the history may lack something, only a line that the framework named itself is shown.
- A secret on the line that is shown is hidden if its name or its form says that it is one. This does not hold for every way of writing it, see [Secrets](#secrets) and, for Python, [Secrets from Python](#secrets-from-python).

## The causes

- A single digit gets no cause unless a React object confirms the cell.
- "Lost write" is said for numbers, or when a value was written back unchanged. Not for other lost text.
- Two fast clicks on a plus and minus control can be named a lost write.
- Two clicks on "+100" that both write the same value are not.
- A value that one request read and its child request wrote is not named.
- For two writes less than 20 ms apart from two processes, the next read of the row tells which came last. A cell that is only read inside transactions keeps the order of their times.
- "Stale screen" is not said for a change made by the request that read the value, or by a request of the page that no click started.
- Of a value that a request wrote, showed and then rolled back, the card names no writer and says what the database holds. It does not say that the write was taken back.
- "Not saved" is not said when the request goes on to a local server that runs without the tool.
- A write that your code rolls back on purpose, as in a dry run, is called "Not saved" when the click saved nothing else.
- Where it is open whether a text is meant to show the current value, no cause is given and nothing lights up. The card still shows that the value changed.
- When the history knows that it lacks something, the card names no cause and says so.
- A page that answers from the browser's cache with an id from an earlier start, or one poll that lost rows, gets no cause until a reload.
- When several writes did not say which rows they changed, the card names the newest, which can be a polling job. It says that the rows are unknown.
- With heavily overlapping actions, a "Before" value can be wrong now and then.
- "Not saved" is not said while no query of the app has been seen.
- In a click with several requests, one that failed without trying to write is not reported as "Not saved" when another one saved something.

## The page and the card

- You need a mouse. No value can be picked with the keyboard, and the card does not take the focus.
- While Alt is held, a press does not reach your app, so an Alt+drag of your own does not work. A press on a `<canvas>` does reach it.
- On a page with no React root inside `<body>`, a style for the last element of `<body>` can stop applying while Alt is held.
- Form fields are not looked at.
- Text inside iframes and inside your app's own shadow DOM is not found.
- A click more than 24 px from a text opens nothing.
- Text on the card cannot be selected with the mouse. Use "Copy for AI".
- A `fetch` POST answered with a redirect shows the id of the final GET.
- A form sent without JavaScript is not linked to its click.
- Nothing shows while the page is still loading and React has not taken over.
- With very long values the likely cause can be below the visible part of the card.
- After a server restart there is no current value until the new process has run a query.
- Nothing is shown of a database that `pg` reaches through one socket your app opened itself, or whose `stream` function gives out one socket for all. The terminal says so.
- Settings made with `SET` after connecting are not copied to the tool's connection.
- A short-lived database password can expire for the tool's connection.
- A row hidden by row level security cannot be read.
- Your app's own `diagnostics_channel` subscribers see the requests the tool sends. An error tracker that listens there may record them (not tried).

## Secrets

- Masking goes by the names of columns. A secret under another name is shown, unless it has the form of a well-known key.
- Personal data, such as e-mail addresses, phone numbers and identity numbers, is not masked.
- A secret that the app only wrote with an `INSERT` without `RETURNING` is not known if it stands in the text of the query instead of a parameter, or if the `INSERT` does not name its columns. Then it can show.
- So can a password, or a code of letters only, that only your app's own code knows.
- A click on digits inside a secret, such as `Kedi#9041` or a card number, shows these digits. A click on the value of a secret in your code shows it.
- In a line of JavaScript or TypeScript that the card shows, `apiKey: '...'` and `apiKey = '...'` are hidden. The secret still shows with a type behind the name (`const apiKey: string = '...'`), behind `??` or `||` (`process.env.API_KEY ?? '...'`), in a call (`setPassword('...')`), and under a name in quotes right behind `= {` (`const config = { "password": '...' }`).
- On Postgres, a secret inside a `CASE` without `AS` is not recognised.
- On Postgres, a secret in a whole row that comes as one value is shown, as with `select u::text from users u`, `concat(u)`, `row(u.*)` or `returning u`. So is one in an error message of Postgres that quotes such a row.
- A secret of one or two letters or digits that equals a value of the database stays readable there.
- Error messages of MySQL, SQLite and Postgres are cleaned where the statement names a secret, and those of MySQL in English also where only the index does. Where nothing names it, as in a message that a trigger writes, a secret can show in one.
- Such a cleaned message can lack a harmless word that the database had put in quotes.
- In MongoDB, a secret that stands only inside `$expr`, or in a `$match` within `$lookup` or `$facet`, is not known. If no document with it came back, it can show in the address on the card.
- Secrets inside lists, JSON and binary data are known by the name of the column or by their name in the JSON. Of a large JSON value under another name only the beginning is searched, and none of a JSON text over 100,000 characters.
- On Node, a secret that a query takes out of JSON by a parameter, as in `config ->> $1` with `password`, is not recognised and shows.
- With Prisma, a list or JSON in a field with a harmless name whose column has the name of a secret (`@map`) is known when it is read, not when it is written with `{ set: … }`.
- Up to 500 such secrets of each query are known, each up to 4,000 characters long. If there are more or longer ones, every label and every value without a known source shows dots, except numbers of up to three digits. In MongoDB, binary data or a text over 2,000 characters under the name of a secret does the same.
- On Postgres, a list of JSON with a word like `token` or `password` in one of its texts, such as `array[json_build_object('label', 'Token count')]`, makes every text without a known source on that page show dots.
- A stored password that is very short or an ordinary word, such as `test` or a PIN like 120, is hidden everywhere, so a label or an address can show dots.

## An AI that asks by itself

- `but-why mcp` finds the app only if both run the same version of the tool, as the same user and with the same temp folder. An app in a container is not found.
- It speaks MCP over stdin and stdout, in the revisions from 2024-11-05 to 2026-07-28. Its two tools give text only.
- It keeps the last 20 cards of all projects, until the command that holds the history ends. A card is as old as the click: the answer says how old.
- `last_action` does not know on which page the click was.
- On a Mac some assistants start it without `TMPDIR`. It then asks the system for the temp folder (not tried).

## Terminal and lines of code

- SvelteKit, Nuxt and Astro load server files when they are first needed. If the first page uses no database, the terminal says after 4 s that it has not seen a library yet.
- Terminals share one history only if they run the same version of But Why.
- On Windows, after Ctrl+C, `cmd.exe` can still ask to terminate the batch job of `npx`.
- On Windows, an app that needs long to shut down can outlive the command.
- On Windows, a command with a line break in an argument is refused.
- Ctrl+C has not been tried by hand in a visible terminal window.
- A loader that rewrites your code without a source map gives no line.
- Code that still runs after its file was edited gets the line where it stands now, but only if nothing before it in the same function, class or object has changed. Otherwise it shows no line.
- If the output of `tsc` is older than its source when the app starts, a line can be wrong. Compile again, or set `inlineSources`.
- Server code that Vite runs in development has a line only if Node runs with `--enable-source-maps`. Code that runs through `node:vm`, as `vite-node` does it, has none.
- With `next dev --no-server-fast-refresh`, after an edit an object kept in `globalThis`, such as a database client, loses its line. So can a request that is still running while its code loads again.
- An error's stack can have one extra line: from the tool while a CommonJS file loads or inside a `pg` callback, and from Node 22 in socket callbacks.
