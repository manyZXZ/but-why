"""An app that stays: it runs every line it reads on a connection of its own, which stays open, and prints what came of it.
Arguments: the driver, and what the time limits of the tool's questions are divided by. Without an address in DATABASE_URL libpq finds its own way."""
import json
import os
import sys
import time
from threading import Thread

from _but_why import asking, context, psycopg3

driver, by = sys.argv[1], float(sys.argv[2])
psycopg3.LIMIT /= by
connect = __import__(driver).connect
kept = []


def stop():
    """Gives a question up after half a second, long before its own limit."""
    psycopg3.LIMIT, steps = 20, 0
    source = next(iter(asking._sources.values()))
    own = source.connect()

    def run():
        try:
            source.run(own, 'select 1::text', [])
        except Exception:
            pass
    thread = Thread(target=run)
    thread.start()
    begin = time.monotonic()
    while time.monotonic() - begin < 0.5:
        time.sleep(0.01)
        steps += 1
    is_waiting, begin = thread.is_alive(), time.monotonic()
    source.stop(own)
    thread.join(5)
    took = time.monotonic() - begin
    own.close()
    return {'steps': steps, 'took': took, 'ended': is_waiting and not thread.is_alive()}


for number, line in enumerate(sys.stdin):
    context.enter(f'line {number}')
    text = json.loads(line)
    if text == {'stop': True}:
        got = stop()
    elif isinstance(text, dict):
        got = [asking.answer({'id': '1', 'do': 'ask', 'db': name, 'sql': text['ask'], 'params': [], 'keep': 0}) for name in list(asking._sources)]
    else:
        own = connect(os.environ.get('DATABASE_URL', ''), **({} if 'DATABASE_URL' in os.environ else {'connect_timeout': 9}))
        own.autocommit = True
        cur = own.cursor()
        cur.execute(text)
        got = cur.description and cur.fetchall()
        kept.append(own)
    print(json.dumps(got, default=str), flush=True)
