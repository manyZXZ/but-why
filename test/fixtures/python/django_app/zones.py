"""Makes a handler of Django with settings of many kinds, CASE says which. It prints what the app sees of them, and in which zone Django shows times."""
import json
import os
import sys
from datetime import timedelta, timezone
from enum import Enum

from django.conf import global_settings, settings
from django.core.handlers.wsgi import WSGIHandler
from django.utils.functional import SimpleLazyObject

case, out = os.environ['CASE'], {}


class Others:
    """Settings of a project's own making, which lack some names."""
    DEBUG, MIDDLEWARE = True, []


class Zone(str, Enum):
    TR = 'Europe/Istanbul'


class Broken(Others):
    USE_TZ = True

    @property
    def TIME_ZONE(self):
        raise RuntimeError('a mistake in the settings')


SHAPES = {
    'a zone': {'USE_TZ': True, 'TIME_ZONE': 'Europe/Istanbul'},
    'another one later': {'USE_TZ': True, 'TIME_ZONE': 'Europe/Istanbul'},
    'one worked out late': {'USE_TZ': True, 'TIME_ZONE': SimpleLazyObject(lambda: 'Europe/Istanbul')},
    'a text with another name': {'USE_TZ': True, 'TIME_ZONE': Zone.TR},
    'without zones': {'USE_TZ': False, 'TIME_ZONE': 'Europe/Istanbul'},
    'nothing said': {},
    'no text': {'USE_TZ': True, 'TIME_ZONE': timezone(timedelta(hours=3))},
    'None': {'USE_TZ': True, 'TIME_ZONE': None},
    'an empty text': {'USE_TZ': True, 'TIME_ZONE': ''},
}
if case in ('a wrong file', 'a file that reads itself'):
    os.environ['DJANGO_SETTINGS_MODULE'] = {'a wrong file': 'wrong_settings'}.get(case, 'own_settings')
else:
    settings.configure({'no such names': Others(), 'broken': Broken()}.get(case, global_settings), DEBUG=True, **SHAPES.get(case, {}))
if case == 'another one later':
    settings.TIME_ZONE = 'Asia/Tokyo'
try:
    WSGIHandler()
    out['kept'] = sorted(name for name in vars(settings) if name != '_wrapped')     # Django keeps what somebody has read
    from django.utils.timezone import get_default_timezone_name
    out['zone'] = get_default_timezone_name() if settings.USE_TZ else None
except Exception as error:
    out['error'] = [type(error).__name__, str(error)]
if '_but_why.guard' in sys.modules:
    sys.modules['_but_why.link'].delivered(10)
    print('on' if sys.modules['_but_why.guard'].is_on() else 'off', file=open(os.environ['IS_ON'], 'w'))
print(json.dumps(out))
