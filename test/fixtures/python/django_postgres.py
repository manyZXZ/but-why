"""Reads and writes with Django, which has a loader of its own for times, JSON and addresses."""
import json
import os
import sys
from datetime import datetime, timezone
from urllib.parse import urlsplit

if os.environ['DRIVER'] == 'psycopg2':
    sys.modules['psycopg'] = None                            # as if it were not there: Django would take it first

import django
from django.conf import settings
from django.db import connection, models

url = urlsplit(os.environ['DATABASE_URL'])
settings.configure(DEBUG=True, USE_TZ=True, TIME_ZONE='UTC', DATABASES={'default': {
    'ENGINE': 'django.db.backends.postgresql', 'NAME': url.path[1:], 'USER': url.username, 'PASSWORD': url.password, 'HOST': url.hostname, 'PORT': url.port}})
django.setup()


class Visit(models.Model):
    who = models.CharField(max_length=20)
    at = models.DateTimeField()
    more = models.JSONField()
    address = models.GenericIPAddressField()

    class Meta:
        app_label = 'shop'
        db_table = 'visits'


with connection.schema_editor() as editor:
    editor.create_model(Visit)
Visit.objects.create(who='Anna', at=datetime(2026, 5, 4, 3, 2, 1, tzinfo=timezone.utc), more={'page': [1, 'two']}, address='10.0.0.1')
visit = Visit.objects.get(id=1)
connection.close()
json.dump([visit.who, str(visit.at), visit.more, visit.address], sys.stdout)
