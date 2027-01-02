"""How a driver would offer a file of SQLite: a connection that only reads, with a limit of its own."""
import sqlite3
import time
from pathlib import Path

LIMIT = 2.0


def connect(file):
    connection = sqlite3.connect(f'{Path(file).as_uri()}?mode=ro', uri=True, timeout=0, cached_statements=0)
    connection.text_factory = lambda data: data.decode('utf-8', 'replace')
    return connection


def run(connection, sql, params):
    end = time.monotonic() + LIMIT
    connection.set_progress_handler(lambda: time.monotonic() > end, 1000)
    return connection.execute(sql, params).fetchall()
