import time

from django.db import connection, transaction
from django.db.models import F
from django.forms.models import model_to_dict

from .models import Product, User


def me():
    return model_to_dict(User.objects.get(id='u1'))  # READ:me


def buy():
    """Loses what somebody else wrote while it waits."""
    user = User.objects.get(id='u1')  # READ:buy
    print('Buy has read', flush=True)
    time.sleep(3)
    user.coins -= 30
    user.save()  # WRITE:buy
    return {'coins': user.coins}


def daily():
    User.objects.filter(id='u1').update(coins=F('coins') + 100)  # WRITE:daily
    return User.objects.values('coins').get(id='u1')


def products():
    return [model_to_dict(product) for product in Product.objects.order_by('id')]  # READ:products


def take(id):
    with connection.cursor() as cursor:
        cursor.execute('UPDATE products SET stock = stock - 1 WHERE id = %s', [id])  # WRITE:take
        cursor.execute('SELECT stock FROM products WHERE id = %s', [id])
        stock, = cursor.fetchone()
    return {'id': id, 'stock': stock}


def failing(id):
    """Says that it went well, but its transaction was rolled back."""
    with transaction.atomic():
        Product.objects.filter(id=id).update(stock=F('stock') - 1)  # WRITE:failing
        transaction.set_rollback(True)
    return {'ok': True}
