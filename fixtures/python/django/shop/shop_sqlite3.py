import time

from django.db import transaction
from django.db.models import F

from .models import Product, User


def me():
    return User.objects.values('id', 'name', 'coins').get(id='u1')  # READ:me


def buy():
    """Loses what somebody else wrote while it waits."""
    user = User.objects.get(id='u1')  # READ:buy
    print('Buy has read', flush=True)
    time.sleep(3)
    coins = user.coins - 30
    User.objects.filter(id='u1').update(coins=coins)  # WRITE:buy
    return {'coins': coins}


def daily():
    User.objects.filter(id='u1').update(coins=F('coins') + 100)  # WRITE:daily
    return User.objects.values('coins').get(id='u1')


def products():
    return list(Product.objects.order_by('id').values('id', 'name', 'price', 'stock'))  # READ:products


def take(id):
    Product.objects.filter(id=id).update(stock=F('stock') - 1)  # WRITE:take
    return Product.objects.values('id', 'stock').get(id=id)


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with transaction.atomic():
        Product.objects.filter(id=id).update(stock=F('stock') - 1)  # WRITE:failing
        transaction.set_rollback(True)
    return {'ok': True}
