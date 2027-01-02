import asyncio
import os

from sqlalchemy import make_url, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

engine = create_async_engine(make_url(os.environ['DATABASE_URL']).set(drivername='postgresql+psycopg'))
Session = async_sessionmaker(engine)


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


async def me():
    async with Session() as session:
        user = await session.get(User, 'u1')  # READ:me
        return {'id': user.id, 'name': user.name, 'coins': user.coins}


async def buy():
    """Loses what somebody else wrote while it waits."""
    async with Session() as session:
        user = await session.get(User, 'u1')  # READ:buy
        print('Buy has read', flush=True)
        await asyncio.sleep(3)
        user.coins = coins = user.coins - 30
        await session.commit()  # WRITE:buy
    return {'coins': coins}


async def daily():
    async with Session.begin() as session:
        coins = await session.scalar(update(User).where(User.id == 'u1').values(coins=User.coins + 100).returning(User.coins))  # WRITE:daily
    return {'coins': coins}


async def products():
    async with Session() as session:
        rows = await session.execute(select(Product.id, Product.name, Product.price, Product.stock).order_by(Product.id))  # READ:products
        return [dict(row) for row in rows.mappings()]


async def take(id):
    async with Session.begin() as session:
        rows = await session.execute(update(Product).where(Product.id == id).values(stock=Product.stock - 1).returning(Product.id, Product.stock))  # WRITE:take
        return dict(rows.mappings().one())


async def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    async with Session() as session:
        await session.execute(update(Product).where(Product.id == id).values(stock=Product.stock - 1))  # WRITE:failing
        await session.rollback()
    return {'ok': True}
