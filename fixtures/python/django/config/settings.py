import os

DEBUG = True
SECRET_KEY = 'only-for-this-example'
ROOT_URLCONF = 'config.urls'
INSTALLED_APPS = ['shop']
# What `startproject` puts here, without what needs users and sessions.
MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]
TEMPLATES = [{'BACKEND': 'django.template.backends.django.DjangoTemplates', 'APP_DIRS': True}]
DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': os.environ['DATABASE_URL'], 'OPTIONS': {'timeout': 5}}}
