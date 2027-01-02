"""Watches Django: whether its settings let the tool work at all, its handlers for both kinds of servers, and the threads that its async queries run in."""
import sys
from collections.abc import Callable
from contextlib import suppress
from functools import wraps
from threading import get_ident
from types import ModuleType

from .asgi import watch_asgi
from .context import carried
from .frameworks import say_loaded
from .guard import is_on, quietly, turn_off
from .link import announce
from .site import place_now
from .wsgi import passed_over, watch_wsgi

_reading: list[int] = []                                     # the threads that come for the settings just now, once for each call


def settings(module: ModuleType) -> None:
    """Nothing of Django comes to a database before its settings are there, and a script can do that without `django.setup`. So these are the two ways in."""
    for name in ('_setup', 'configure'):
        _look_after(module, name)


def _look_after(module: ModuleType, name: str) -> None:
    call = getattr(module.LazySettings, name)

    @passed_over
    @wraps(call)
    def read(self, *args, **more):
        __traceback_hide__ = True
        if self is not module.settings:                      # a library can have some of its own
            return call(self, *args, **more)
        me = get_ident()
        is_inner = me in _reading                            # the file reads `settings` itself. The outer call looks, once the file is at its end
        _reading.append(me)
        try:
            return call(self, *args, **more)
        finally:                                             # an error can leave some settings behind too
            _reading.remove(me)
            if not is_inner:
                quietly(_look_at_settings, self)
    setattr(module.LazySettings, name, read)


def _look_at_settings(settings) -> None:
    if settings.configured:                                  # `_wrapped`, because `settings` would keep the value
        _may_watch(getattr(settings._wrapped, 'DEBUG', False))


def wsgi(module: ModuleType) -> None:
    _watch(module.WSGIHandler, watch_wsgi)


def asgi(module: ModuleType) -> None:
    _watch(module.ASGIHandler, watch_asgi)


def _watch(handler: type, watch: Callable[[Callable], Callable]) -> None:
    handler.__call__ = watch(handler.__call__)
    init = handler.__init__

    @passed_over
    @wraps(init)
    def created(self, *args, **more):
        __traceback_hide__ = True
        init(self, *args, **more)
        quietly(_look_at_handler)
    handler.__init__ = created


def _look_at_handler() -> None:
    """Once more, because DEBUG can change. Only a process that has a handler serves somebody."""
    conf = sys.modules['django.conf']
    # As above, if it is the one of Django: another library may have put its own there.
    found = conf.settings._wrapped if isinstance(conf.settings, conf.LazySettings) else conf.settings
    if _may_watch(getattr(found, 'DEBUG', False)):
        say_loaded('Django', **_zone_of(found))
        announce('http')


def _zone_of(found) -> dict[str, str]:
    """In which zone Django shows times, if it does so at all. What is wrong with these two settings is between the app and Django."""
    with suppress(Exception):
        if found.USE_TZ and isinstance(zone := found.TIME_ZONE, str) and zone:
            return {'zone': ''.join(zone)}                   # a lazy one passes for a text, but it cannot be sent. `str` of an Enum is its name
    return {}


def _may_watch(debug) -> bool:
    """Whether the settings are for development. If not, the tool is turned off for good: what this process reads may be the data of real people."""
    if debug:
        return True
    announce('Django DEBUG', False)                         # the command has a text for this name
    turn_off('Django DEBUG')
    return False


def threads(module: ModuleType) -> None:
    """`aget` and the like run their query in another thread, where no line of the app is to be seen. So the place of the call goes along."""
    call = module.SyncToAsync.__call__

    @passed_over
    @wraps(call)
    async def placed(self, *args, **more):
        __traceback_hide__ = True
        if not is_on():
            return await call(self, *args, **more)
        token = carried.set(place_now(None))
        try:
            return await call(self, *args, **more)
        finally:
            try:
                carried.reset(token)
            except ValueError:
                pass                                         # Python clears a call away that never came to its end, in another context
    module.SyncToAsync.__call__ = placed
