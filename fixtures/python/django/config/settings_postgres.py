import os
from urllib.parse import urlsplit

from .settings import *

url = urlsplit(os.environ['DATABASE_URL'])
DATABASES = {'default': {
    'ENGINE': 'django.db.backends.postgresql',
    'HOST': url.hostname,
    'PORT': url.port or '',
    'USER': url.username,
    'PASSWORD': url.password or '',
    'NAME': url.path[1:],
}}
