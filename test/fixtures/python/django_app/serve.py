"""Serves the Django app on PORT. SERVER says with what: `runserver` (WSGI, with a second process that waits for edits) or `uvicorn` (ASGI)."""
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
sys.path.append(os.path.join(here, 'site-packages'))
os.environ['DJANGO_SETTINGS_MODULE'] = 'shop.settings'


def make_tables():
    import django
    django.setup()
    from django.db import connection
    from shop.models import Item
    with connection.schema_editor() as editor:
        editor.create_model(Item)
    Item.objects.bulk_create([Item(name='apple', stock=3), Item(name='pear', stock=20)])
    connection.close()


if __name__ == '__main__':
    if not os.path.exists(os.environ['DATABASE']):
        make_tables()
    if os.environ['SERVER'] == 'uvicorn':
        import uvicorn
        uvicorn.run('shop.asgi:application', host='localhost', port=int(os.environ['PORT']), lifespan='off', log_level='critical')
    else:
        from django.core.management import execute_from_command_line
        execute_from_command_line(['manage.py', 'runserver', f'localhost:{os.environ["PORT"]}'])
