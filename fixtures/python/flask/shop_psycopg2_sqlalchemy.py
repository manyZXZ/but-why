import os
import time

from sqlalchemy import create_engine, make_url, select, update
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

engine = create_engine(make_url(os.environ['DATABASE_URL']).set(drivername='postgresql+psycopg2'))
Session = sessionmaker(engine)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = 'users'

    id: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]
    coins: Mapped[int]


class Product(Base):
    __tablename__ = 'products'

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str]
    price: Mapped[int]
    stock: Mapped[int]


def me():
    with Session() as session:
        user = session.get(User, 'u1')  # READ:me
        return {'id': user.id, 'name': user.name, 'coins': user.coins}


def buy():
    """Loses what somebody else wrote while it waits."""
    with Session() as session:
        user = session.get(User, 'u1')  # READ:buy
        print('Buy has read', flush=True)
        time.sleep(3)
        user.coins = coins = user.coins - 30
        session.commit()  # WRITE:buy
    return {'coins': coins}


def daily():
    with Session.begin() as session:
        coins = session.scalar(update(User).where(User.id == 'u1').values(coins=User.coins + 100).returning(User.coins))  # WRITE:daily
    return {'coins': coins}


def products():
    with Session() as session:
        rows = session.execute(select(Product.id, Product.name, Product.price, Product.stock).order_by(Product.id))  # READ:products
        return [dict(row) for row in rows.mappings()]


def take(id):
    with Session.begin() as session:
        row = session.execute(update(Product).where(Product.id == id).values(stock=Product.stock - 1).returning(Product.id, Product.stock)).one()  # WRITE:take
    return {'id': row.id, 'stock': row.stock}


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with Session() as session:
        session.execute(update(Product).where(Product.id == id).values(stock=Product.stock - 1))  # WRITE:failing
        session.rollback()
    return {'ok': True}
