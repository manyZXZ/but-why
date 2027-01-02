"""Django over the driver that it wants, or over PyMySQL in its place, which is a usual way to run it."""
import json
import os
from datetime import date, datetime, time, timezone
from decimal import Decimal

if os.environ['DRIVER'] == 'pymysql':
    import pymysql
    pymysql.install_as_MySQLdb()

import django
from django.conf import settings

settings.configure(DEBUG=True, USE_TZ=True, DATABASES={'default': {
    'ENGINE': 'django.db.backends.mysql', 'NAME': '', 'USER': 'anna', 'PASSWORD': os.environ['PASSWORD'], 'HOST': '127.0.0.1', 'PORT': int(os.environ['PORT'])}})
django.setup()

from django.db import connection, models, transaction


class Trip(models.Model):
    name = models.CharField(max_length=40)
    price = models.DecimalField(max_digits=20, decimal_places=2)
    at = models.DateTimeField()
    day = models.DateField()
    clock = models.TimeField()
    done = models.BooleanField()
    doc = models.JSONField()

    class Meta:
        app_label, db_table = 'trips', 'trip'


with connection.cursor() as cursor:
    for text in ('drop database if exists django', 'create database django', 'use django'):
        cursor.execute(text)
with connection.schema_editor() as editor:
    editor.create_model(Trip)
with transaction.atomic():
    trip = Trip.objects.create(name='one', price=Decimal('12345678901234567.89'), at=datetime(2026, 7, 1, 10, tzinfo=timezone.utc), day=date(2026, 7, 1), clock=time(3, 4, 5), done=True, doc={'a': [1]})
trip = Trip.objects.get(id=trip.id)
trip.name = 'two'
trip.save()
print(json.dumps([trip.pk, str(trip.price), str(trip.at), str(trip.clock), trip.done, trip.doc]))
