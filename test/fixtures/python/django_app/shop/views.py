import asyncio

import noted
from django.http import HttpResponse, JsonResponse, StreamingHttpResponse
from django.shortcuts import render

from shop.models import Item


def page(request):
    items = Item.objects.order_by('name')
    return render(request, 'shop.html', {'items': items})  # draws


def items(request):
    found = list(Item.objects.values_list('name', flat=True))  # lists
    return JsonResponse(found, safe=False)


async def one(request):
    item = await Item.objects.aget(name='apple')  # reads
    return JsonResponse({'stock': item.stock})


async def add(request):
    item = await Item.objects.acreate(name='plum')  # adds
    return JsonResponse({'name': item.name})


async def both(request):
    found = await asyncio.gather(Item.objects.aget(name='apple'), Item.objects.aget(name='pear'))
    return JsonResponse([item.stock for item in found], safe=False)


def streamed(request):
    def lines():
        yield 'Stock: '
        yield str(Item.objects.get(name='pear').stock)  # streams
    return StreamingHttpResponse(lines(), content_type='text/plain')


def fails(request):
    return HttpResponse(1 / 0)


def log(request):
    return JsonResponse(noted.queries, safe=False)


def connections(request):
    return JsonResponse(len(noted.made), safe=False)
