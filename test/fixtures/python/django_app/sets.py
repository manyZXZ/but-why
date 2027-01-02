"""Settings that do what the settings of real projects do. CASE says what."""
import logging
import os

import alone

DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.environ['DATABASE']}}

if alone.case in ('reads itself', 'fails halfway', 'imported too early'):
    from django.conf import settings
    settings.TIME_ZONE                                       # from here on Django has settings that are not whole

if alone.case == 'fails inside':
    from django.conf import settings
    INSTALLED_APPS = 'shop'                                  # Django wants a list
    try:
        settings.TIME_ZONE
    except Exception as error:
        alone.out['raised'].append([type(error).__name__, str(error), '_setup'])
    INSTALLED_APPS = []

if alone.case.startswith('fails') and not alone.out['raised']:
    raise RuntimeError('a mistake in the settings')


class Asks(logging.Handler):
    def __init__(self):
        super().__init__()
        from django.db import connection
        alone.asks(connection, 'a handler of LOGGING')


if alone.case == 'logging':
    LOGGING = {'version': 1, 'disable_existing_loggers': False, 'handlers': {'asks': {'class': 'sets.Asks'}}, 'root': {'handlers': ['asks']}}

DEBUG = alone.watches

if alone.case == 'imported':
    from django.conf import settings
    settings.TIME_ZONE                                       # nothing is missing any more, but the file is not at its end
