import os

from django.apps import AppConfig


class ShopConfig(AppConfig):
    name = 'shop'

    def ready(self):
        """Some apps ask their database this early, although Django warns of it."""
        if 'READY' in os.environ:
            from django.db import connection
            with connection.cursor() as cursor:
                cursor.execute("SELECT 'ready'")
