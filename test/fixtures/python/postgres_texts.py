"""
Reads 30,000 texts of random pieces by the quick look at a text. Prints those where it does not see that the search path changes, or says something else of the
tables than `changes_tables`, and how many change each of them.
"""
import json
import os
import random
import sys

sys.path.insert(0, os.environ['SIDE'])
from _but_why.psycopg3 import _change_of, _split, look
from _but_why.sqltext import changes_tables

PIECES = ['set', 'SET', 'Reset', 'discard', 'set local', 'SET\nSession', 'schema', 'SCHEMA', 'all', 'ALL', 'search_path', '"search_path"', 'Search_Path', '=', 'to', "'shop'",
          'default', 'offset', "set_config('search_path', 'shop', false)", "Set_Config ( $1, 'shop', true)", 'select', '1', ';', ';', ';', 'create', 'Create',
          'ALTER', 'drop', 'created', 'table', 'dropped', 'begin', 'commit',
          '-- ; drop\n', '/* ; /* create */ */', "'; alter'", '";create"', '$$ ; drop $$', '$a$; create $$ $a$', "e'\\'; drop'", '%s', 'é', 'İ']
some = random.Random(1)
missed, other, moving, changing = [], [], 0, 0
for _ in range(30_000):
    text = ''.join(piece + some.choice([' ', ' ', '\n', '\t ']) for piece in some.choices(PIECES, k=some.randint(1, 9)))
    found, moves, changes = look(text), any(_change_of(one, ['search_path']) for one in _split(text)), changes_tables(text)
    moving, changing = moving + moves, changing + changes
    if moves and not found.moves:
        missed.append(text)
    if changes != found.changes:
        other.append(text)
print(json.dumps({'missed': missed[:5], 'other': other[:5], 'moving': moving, 'changing': changing}))
