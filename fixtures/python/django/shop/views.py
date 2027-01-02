from django.http import JsonResponse
from django.shortcuts import render
from django.views.decorators.http import require_GET, require_POST

from . import shop_sqlite3 as db


@require_GET
def home(request):
    return render(request, 'home.html')


@require_GET
def shop(request):
    return render(request, 'shop.html')


@require_GET
def server(request):
    return render(request, 'server.html', {'products': db.products()})


@require_GET
def me(request):
    return JsonResponse(db.me())


@require_GET
def products(request):
    return JsonResponse(db.products(), safe=False)


@require_POST
def buy(request):
    return JsonResponse(db.buy())


@require_POST
def daily(request):
    return JsonResponse(db.daily())


@require_POST
def take(request):
    return JsonResponse(db.take(int(request.GET['id'])))


@require_POST
def failing(request):
    return JsonResponse(db.failing(int(request.GET['id'])))
