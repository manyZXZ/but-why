from django.http import JsonResponse
from django.shortcuts import render
from django.views.decorators.http import require_GET, require_POST

from . import shop_psycopg_async as db


@require_GET
async def home(request):
    return render(request, 'home.html')


@require_GET
async def shop(request):
    return render(request, 'shop.html')


@require_GET
async def server(request):
    return render(request, 'server.html', {'products': await db.products()})


@require_GET
async def me(request):
    return JsonResponse(await db.me())


@require_GET
async def products(request):
    return JsonResponse(await db.products(), safe=False)


@require_POST
async def buy(request):
    return JsonResponse(await db.buy())


@require_POST
async def daily(request):
    return JsonResponse(await db.daily())


@require_POST
async def take(request):
    return JsonResponse(await db.take(int(request.GET['id'])))


@require_POST
async def failing(request):
    return JsonResponse(await db.failing(int(request.GET['id'])))
