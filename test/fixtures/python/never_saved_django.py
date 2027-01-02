"""A workshop in Django with ATOMIC_REQUESTS: `/save` changes a price, shows it and has its transaction rolled back, as an error handler does."""
import os
import sys

import django
from django.conf import settings

settings.configure(DEBUG=True, ROOT_URLCONF=__name__, TEMPLATES=[{'BACKEND': 'django.template.backends.django.DjangoTemplates'}], DATABASES={'default': {
    'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.path.join(os.environ['FOLDER'], 'shop.db'), 'ATOMIC_REQUESTS': True}})
django.setup()

from django.core.management import execute_from_command_line  # noqa: E402
from django.db import connection, models, transaction  # noqa: E402
from django.http import HttpResponse  # noqa: E402
from django.template import engines  # noqa: E402
from django.urls import path  # noqa: E402

PAGE = '<!doctype html><html><head><title>Workshop</title></head><body><p>Price: <b>{{ price }}</b></p></body></html>'


class Product(models.Model):
    price = models.CharField(max_length=10)

    class Meta:
        app_label = 'shop'
        db_table = 'products'


with connection.schema_editor() as editor:
    editor.create_model(Product)
Product.objects.create(price='3.50')


def save(request):
    Product.objects.filter(pk=1).update(price='17.99')
    price = Product.objects.get(pk=1).price
    transaction.set_rollback(True)
    return HttpResponse(engines['django'].from_string(PAGE).render({'price': price}))


urlpatterns = [path('save', save)]

if __name__ == '__main__':
    execute_from_command_line([sys.argv[0], 'runserver', '--noreload', f'127.0.0.1:{os.environ["PORT"]}'])
