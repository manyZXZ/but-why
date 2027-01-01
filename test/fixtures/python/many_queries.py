"""1,000 queries, one after the other. Prints the milliseconds they took."""
import json
import os
import sqlite3
import sys
from time import perf_counter

db = sqlite3.connect(os.environ['DATABASE_FILE'])


def ask(n):
    return db.execute("select ? as id, ? as name, datetime('now') as at", (n, f'name {n}')).fetchall()


for n in range(200):
    ask(n)
start = perf_counter()
for n in range(1_000):
    ask(n)
ms = (perf_counter() - start) * 1_000
db.close()
print(json.dumps(ms), flush=True)
sys.stdin.read()                                             # stays until the test has all events: a process that ends leaves out the oldest reads that still wait
