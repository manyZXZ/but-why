"""Values of 30,000 characters that an adapter of the app writes, as pgvector does it, with the library that DRIVER names. Prints the milliseconds of each query in QUERIES."""
import json
import os
import random
import sys
from statistics import median
from time import perf_counter

driver = __import__(os.environ['DRIVER'])
con = driver.connect(os.environ['DATABASE_URL'])
con.autocommit = True


class Value(str):
    pass


class Plain(Value):
    """Stays as it is."""


if driver.__name__ == 'psycopg2':
    driver.extensions.register_adapter(Value, lambda value: driver.extensions.QuotedString(str(value)))
    driver.extensions.register_adapter(Plain, lambda value: driver.extensions.AsIs(str(value)))
    cur = con.cursor()
else:
    class Dumper(driver.adapt.Dumper):
        def dump(self, obj):
            return obj.encode()

    class AsItIs(Dumper):
        quote = Dumper.dump
    con.adapters.register_dumper(Value, Dumper)
    con.adapters.register_dumper(Plain, AsItIs)
    cur = driver.ClientCursor(con)

some = random.Random(1)
WORDS = ['the lamp', 'was created', 'with', 'the schema', 'a set of', 'to discard', 'was reset', 'the end;', 'a drop', "it's"]


def vector():
    return '[' + ','.join(str(some.random()) for _ in range(1536)) + ']'


QUERIES = {
    'vector': ('select id from notes order by length(%s) limit 5', lambda: Value(vector())),
    'changed vector': ('update notes set text = %s where id = 1', lambda: Value(vector())),
    'new vector': ('insert into notes (created_at, text) values (now(), %s)', lambda: Value(vector())),
    'array': ('select created_at from notes where id = cardinality(%s)', lambda: Plain('array' + vector())),
    'prose': ('insert into notes (created_at, text) values (now(), %s)', lambda: Value(' '.join(some.choices(WORDS, k=3400)))),
}
cur.execute('create temporary table notes (id int, text text, created_at timestamptz)')
took = {}
for name, (text, make) in QUERIES.items():
    times = []
    for value in [make() for _ in range(60)]:
        start = perf_counter()
        cur.execute(text, (value,))
        times.append((perf_counter() - start) * 1_000)
    took[name] = median(times)
cur.execute('select 1 as last')
cur.fetchall()
con.close()
print(json.dumps(took), flush=True)
sys.stdin.read()                                             # stays until the test has the last event
