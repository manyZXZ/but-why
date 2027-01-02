"""Middlewares of the app itself. They hand the request on to Django. The function also asks the database itself when the address says `?mine`."""
from asgiref.sync import iscoroutinefunction
from django.utils.decorators import sync_and_async_middleware
from django.utils.deprecation import MiddlewareMixin

from shop.models import Item


@sync_and_async_middleware
def passes(get_response):
    if iscoroutinefunction(get_response):
        async def middleware(request):
            if 'mine' in request.GET:
                await Item.objects.acount()  # mine, async
            return await get_response(request)
    else:
        def middleware(request):
            if 'mine' in request.GET:
                Item.objects.count()  # mine
            return get_response(request)
    return middleware


class Passes:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        return response


class Inner(Passes):
    pass


class Views(MiddlewareMixin):
    def process_view(self, request, view, args, more):
        return None
