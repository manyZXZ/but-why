"""An app that sends a little if it is told where the tool is, and is otherwise the same without it."""
import sys

if len(sys.argv) > 1:
    from _but_why import link
    link.start()
    link.listen(lambda command: {'rows': []})
    link.announce('sqlite3 3.50.4')
    for n in range(50):
        link.send({'t': 'sql', 'requestId': None, 'text': 'select 1', 'rows': [[1]], 'truncated': False, 'error': None})

print('the answer is 42')
print('and a word for the other stream', file=sys.stderr)
sys.exit(3)
