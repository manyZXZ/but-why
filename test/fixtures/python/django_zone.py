"""
A diary in Django on Postgres. Its page writes each time as Django does by itself, in the zone of the settings: ZONE. `/<who>` shows one visitor only.
With LATE the settings have the zone in an object that is worked out when somebody asks. Django cannot show a time with that, so the page names the zone itself.
"""
import os
import sys
from contextlib import nullcontext
from urllib.parse import urlsplit

import django
from django.conf import settings
from django.utils.functional import SimpleLazyObject

url, zone, is_late = urlsplit(os.environ['DATABASE_URL']), os.environ['ZONE'], 'LATE' in os.environ
settings.configure(DEBUG=True, USE_TZ=True, TIME_ZONE=SimpleLazyObject(lambda: zone) if is_late else zone, ROOT_URLCONF=__name__, TEMPLATES=[{'BACKEND': 'django.template.backends.django.DjangoTemplates'}], DATABASES={'default': {
    'ENGINE': 'django.db.backends.postgresql', 'NAME': url.path[1:], 'USER': url.username, 'PASSWORD': url.password, 'HOST': url.hostname, 'PORT': url.port}})
django.setup()

from django.core.management import execute_from_command_line  # noqa: E402
from django.db import models  # noqa: E402
from django.http import HttpResponse  # noqa: E402
from django.template import engines  # noqa: E402
from django.urls import path  # noqa: E402
from django.utils import timezone  # noqa: E402

PAGE = '<!doctype html><html><head><title>Diary</title></head><body>{% for visit in visits %}<p>{{ visit.who }}: <b>{{ visit.at }}</b></p>{% endfor %}</body></html>'


class Visit(models.Model):
    who = models.CharField(max_length=20)
    at = models.DateTimeField()

    class Meta:
        app_label = 'diary'
        db_table = 'visits'


def diary(request, **which):
    with timezone.override(zone) if is_late else nullcontext():
        return HttpResponse(engines['django'].from_string(PAGE).render({'visits': list(Visit.objects.filter(**which).order_by('id'))}))


urlpatterns = [path('', diary), path('<str:who>', diary)]

if __name__ == '__main__':
    execute_from_command_line([sys.argv[0], 'runserver', '--noreload', f'127.0.0.1:{os.environ["PORT"]}'])
