"""An app with a file of SQLite that the real collector asks over the real link. It ends when its input does."""
import os
import sys

import asking_sqlite
from _but_why import asking, link

file = os.path.abspath(sys.argv[1])
link.start()
asking.offer('python shop', {'dialect': 'sqlite', 'file': file}, lambda: asking_sqlite.connect(file), asking_sqlite.run)
sys.stdin.read()
