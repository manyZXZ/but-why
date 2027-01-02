"""A project of Django on SQLite, without a server. The test finds the tool's events by the marks in here. It also runs without the tool."""
import json
import os
from datetime import date, datetime, time, timezone

import django
from django.conf import settings

settings.configure(DEBUG=True, DATABASES={'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.path.join(os.environ['FOLDER'], os.environ['NAME'])}}, USE_TZ=True)
django.setup()
settings.DEBUG = False                                       # the tool goes by the start. From here on the queries go without Django's log of them

from django.db import connection, models  # noqa: E402


class Person(models.Model):
    name = models.CharField(max_length=50)
    is_active = models.BooleanField()
    born = models.DateField(null=True)
    joined = models.DateTimeField()
    wakes = models.TimeField(null=True)
    has_password = models.BooleanField()
    password_changed = models.DateTimeField(null=True)

    class Meta:
        app_label = 'shop'


with connection.schema_editor() as editor:
    editor.create_model(Person)
moment = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
Person.objects.create(name='Ada', is_active=True, born=date(1990, 5, 1), joined=moment, wakes=time(7, 30), has_password=True, password_changed=moment.replace(microsecond=678000))
Person.objects.create(name='Alan', is_active=False, joined=moment, has_password=False)

seen = [[repr((one.name, one.is_active, one.born, one.joined, one.wakes, one.has_password, one.password_changed)) for one in Person.objects.order_by('id')]]  # by the ORM
seen.append(repr(list(Person.objects.order_by('id').values('is_active', 'born', 'joined', 'password_changed'))))  # by values
with connection.cursor() as cursor:
    cursor.execute('create table old (stamp timestamp, flag bool)')
    cursor.execute("insert into old values ('2026-01-02T03:04:05', 1), ('no date', 'yes')")
    cursor.execute('select stamp, flag from old')  # of another app
    seen.append(repr(cursor.fetchall()))
connection.force_debug_cursor = True                         # as `DEBUG = True` does it
seen.append(repr([Person.objects.filter(name='Ada', is_active=True).count(), connection.queries[-1]['sql']]))  # in debug
print(json.dumps(seen))
