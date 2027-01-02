"""A shop and a short command on the same file. Without a word to say it is the server: one request for each line of its input. With `price` it is the command."""
import os
import sqlite3
import sys

from _but_why import context, link, statement

file = os.path.join(os.environ['FOLDER'], 'shop.db')

if sys.argv[1:] == ['price']:
    con = sqlite3.connect(file)
    con.execute('update products set price = ? where id = ?', (410, 1))  # price
    con.commit()
    con.close()
else:
    con = sqlite3.connect(file)
    con.execute('create table if not exists products (id integer primary key, price int)')
    con.execute('insert or ignore into products values (1, 100)')
    con.commit()
    for name in sys.stdin:
        link.send({'t': 'request', 'id': name.strip(), 'method': 'GET', 'path': '/shop', 'at': context.tick()})
        token = context.enter(name.strip())
        rows = con.execute('select id, price from products where id = ?', (1,)).fetchall()
        statement.finish(name.strip())
        link.send({'t': 'response', 'id': name.strip(), 'status': 200, 'at': context.tick()})
        context.leave(token)
        print(rows[0][1], flush=True)
