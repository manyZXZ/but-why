"""A process that serves nobody, as a command of manage.py, a worker or a test run. Its queries say by a name where they stand. It prints what the app sees."""
import json
import os
import sys
import warnings

from serve import make_tables

make_tables()

import django
from django.conf import settings
from django.core.handlers.wsgi import WSGIHandler
from django.test import override_settings
from django.test.utils import setup_test_environment
from shop.models import Item


def warns(get_response):
    warnings.warn('for the line that makes the handler', stacklevel=4)
    return get_response


def asks(name):
    return Item.objects.filter(name=name).exists()


out = [asks('after setup')]
django.setup()
out.append(asks('after another setup'))
with override_settings(DEBUG=not settings.DEBUG):
    out.append(asks('with the other DEBUG'))
setup_test_environment(debug=False)                          # as `manage.py test`, whatever the settings say
out.append(asks('in a test'))
if '_but_why.link' in sys.modules:
    sys.modules['_but_why.link'].delivered(10)               # what still waits when the tool is turned off does not go out any more
settings.MIDDLEWARE = ['__main__.warns']
with warnings.catch_warnings(record=True) as seen:
    warnings.simplefilter('always')
    WSGIHandler()  # warned
out.append(asks('after a handler'))
print(json.dumps({'found': out, 'warned': [[os.path.basename(one.filename), one.lineno] for one in seen]}))
