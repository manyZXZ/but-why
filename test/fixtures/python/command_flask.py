"""`flask seed`: a command of Flask that writes and ends."""
import os
import sqlite3

from flask import Flask

app = Flask(__name__)


@app.cli.command('seed')
def seed():
    con = sqlite3.connect(os.path.join(os.environ['FOLDER'], 'shop.db'))
    con.execute('update products set price = ? where id = ?', (410, 1))  # seed
    con.commit()
    con.close()
