import os

DEBUG = os.environ.get('DEBUG', '1') == '1'
SECRET_KEY = 'only for the tests'
ALLOWED_HOSTS = ['*']
ROOT_URLCONF = 'shop.urls'
INSTALLED_APPS = ['django.contrib.staticfiles', 'noted', 'shop']
STATIC_URL = 'static/'
# The app's own stand around those of Django and of a library, and two are the last before the view. Behind uvicorn the work of a view waits in the
# thread of the innermost one that is no `async def`.
MIDDLEWARE = ['shop.middleware.Passes', 'shop.middleware.Views', 'django.middleware.common.CommonMiddleware', 'noted.counts',
              'django.middleware.http.ConditionalGetMiddleware', 'shop.middleware.Inner', 'shop.middleware.passes']
TEMPLATES = [{'BACKEND': 'django.template.backends.django.DjangoTemplates', 'APP_DIRS': True}]
DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.environ['DATABASE'], 'CONN_MAX_AGE': int(os.environ.get('CONN_MAX_AGE', '0'))}}
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'
USE_TZ = os.environ.get('USE_TZ', '1') == '1'
TIME_ZONE = os.environ.get('ZONE', 'America/Chicago')        # the one of Django itself
