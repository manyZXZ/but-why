"""300 queries with 100 rows of 12 columns each, with the library that DRIVER names. Prints the milliseconds that one took: the one in the middle."""
import json
import os
import sys
from statistics import median
from time import perf_counter

con = __import__(os.environ['DRIVER']).connect(os.environ['DATABASE_URL'])
con.autocommit = True
cur = con.cursor()
ROWS = """select g as id, 'name ' || g as name, 'text ' || g as note, g * 1.5 as price, now() as at, g as stock, g * 2 as sold, g > 50 as is_new, 'a' || g as place,
    null::text as color, g / 3.0::float8 as weight, current_date as day from generate_series(1, 100) g where g > %s"""


def ask():
    start = perf_counter()
    cur.execute(ROWS, (0,))
    assert len(cur.fetchall()) == 100
    return (perf_counter() - start) * 1_000


for _ in range(50):
    ask()
took = median(ask() for _ in range(300))
cur.execute('select 1 as last')
cur.fetchall()
con.close()
print(json.dumps(took), flush=True)
sys.stdin.read()                                             # stays until the test has the last event
