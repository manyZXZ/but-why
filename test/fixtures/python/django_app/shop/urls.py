from django.urls import path
from django.views.generic import DetailView

from shop import views
from shop.models import Item

one = DetailView.as_view(model=Item, template_name='one.html')    # a view of Django itself: no line of the app reads the row

urlpatterns = [path(name, getattr(views, name)) for name in ('page', 'items', 'one', 'add', 'both', 'streamed', 'lazy', 'fails', 'log', 'connections')]
urlpatterns += [path('detail/<int:pk>', one), path('wrapped/<int:pk>', views.wrapped(one))]
