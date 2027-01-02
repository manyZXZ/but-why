"""A shop in Flask on sqlite3 with the classic mistake: `/save` changes a price, shows it and never commits."""
import os
import sqlite3

from flask import Flask, render_template_string

app = Flask(__name__)
FILE = os.path.join(os.environ['FOLDER'], 'shop.db')
with sqlite3.connect(FILE) as first:
    first.execute('create table products (id integer primary key, price text not null)')
    first.execute("insert into products values (1, '3.50')")

PAGE = '<!doctype html><html><head><title>Shop</title></head><body><p>Price: <b>{{ price }}</b></p></body></html>'


@app.get('/save')
def save():
    con = sqlite3.connect(FILE)
    con.execute('update products set price = ? where id = ?', ('17.99', 1))
    price = con.execute('select id, price from products where id = ?', (1,)).fetchone()[1]
    con.close()
    return render_template_string(PAGE, price=price)


@app.get('/many')
def many():
    con = sqlite3.connect(FILE)
    con.executemany('insert into products (price) values (?)', [('17.99',), ('18.99',)])
    price = con.execute('select id, price from products order by id').fetchall()[1][1]
    con.close()
    return render_template_string(PAGE, price=price)


app.run(port=int(os.environ['PORT']))
