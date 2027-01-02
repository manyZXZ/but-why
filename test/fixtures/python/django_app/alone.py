"""A script that uses Django without `django.setup()`. CASE says how its settings come in. It prints what the app sees of them, and of its queries."""
import json
import os
import sys
import traceback
import warnings

case, watches = os.environ['CASE'], os.environ['DEBUG'] == '1'
out = {'found': [], 'raised': [], 'kept': []}


def asks(connection, name):
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT '{name}', 'ayse@example.com'")
        out['found'].append(cursor.fetchone()[0])
    if '_but_why.link' in sys.modules:
        sys.modules['_but_why.link'].delivered(10)           # what still waits when the tool is turned off does not go out any more


if __name__ == '__main__':
    sys.modules['alone'] = sys.modules['__main__']           # for the settings
    from django.conf import LazySettings, settings
    from django.db import connection
    from django.test import override_settings

    with warnings.catch_warnings(record=True) as seen:
        warnings.simplefilter('always')
        if case == 'configure':
            databases = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.environ['DATABASE']}}
            settings.configure(DATABASES=databases, EMAIL_HOST='x', **({'DEBUG': True} if watches else {}))
        else:
            os.environ['DJANGO_SETTINGS_MODULE'] = 'sets'
    if case.startswith('imported'):
        import sets                                          # not through Django: nobody comes back to these settings once the file is at its end
    if case == 'of a library':
        LazySettings().configure(COLOR='red')
    wrong = {'configure': settings.configure, 'fails': lambda: settings.DATABASES, 'fails halfway': lambda: settings.DATABASES}.get(case)
    if wrong:
        try:
            wrong()
        except Exception as error:
            out['raised'].append([type(error).__name__, str(error), traceback.extract_tb(error.__traceback__)[-1].name])
    out['kept'] = sorted(name for name in vars(settings) if name != '_wrapped')     # Django keeps what somebody has read
    if case == 'logging':
        import django
        django.setup()
    asks(connection, 'alone')
    with override_settings(DEBUG=not watches):
        asks(connection, 'with the other DEBUG')
    asks(connection, 'after it')
    print(json.dumps({**out, 'warned': [[os.path.basename(one.filename), one.lineno] for one in seen]}))
