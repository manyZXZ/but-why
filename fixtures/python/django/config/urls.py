from django.urls import path

from shop import views

urlpatterns = [
    path('', views.home),
    path('shop', views.shop),
    path('server', views.server),
    path('api/me', views.me),
    path('api/products', views.products),
    path('api/buy', views.buy),
    path('api/daily', views.daily),
    path('api/take', views.take),
    path('api/failing', views.failing),
]
