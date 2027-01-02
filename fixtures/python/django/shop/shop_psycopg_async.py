import asyncio

from asgiref.sync import sync_to_async
from django.db import transaction
from django.db.models import F

from .models import Product, User


async def me():
    return await User.objects.values('id', 'name', 'coins').aget(id='u1')  # READ:me


async def buy():
    """Loses what somebody else wrote while it waits."""
    user = await User.objects.aget(id='u1')  # READ:buy
    print('Buy has read', flush=True)
    await asyncio.sleep(3)
    user.coins -= 30
    await user.asave(update_fields=['coins'])  # WRITE:buy
    return {'coins': user.coins}


async def daily():
    await User.objects.filter(id='u1').aupdate(coins=F('coins') + 100)  # WRITE:daily
    return await User.objects.values('coins').aget(id='u1')


async def products():
    return [product async for product in Product.objects.order_by('id').values('id', 'name', 'price', 'stock')]  # READ:products


async def take(id):
    await Product.objects.filter(id=id).aupdate(stock=F('stock') - 1)  # WRITE:take
    return await Product.objects.values('id', 'stock').aget(id=id)


@sync_to_async
def failing(id):
    """Says that it went well, but its transaction was rolled back. A transaction of Django needs a function that is not async."""
    with transaction.atomic():
        Product.objects.filter(id=id).update(stock=F('stock') - 1)  # WRITE:failing
        transaction.set_rollback(True)
    return {'ok': True}
