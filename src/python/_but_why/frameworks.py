"""Where the frameworks of an app are watched. Every step gets the module that the app has just loaded, see start.py."""
from functools import wraps
from importlib.metadata import PackageNotFoundError, version
from types import ModuleType

from .guard import quietly
from .link import announce
from .wsgi import note_sender, passed_over, watch_wsgi


def flask(module: ModuleType) -> None:
    say_loaded('Flask')
    app = module.Flask
    # Not `wsgi_app`: what an app puts around that may change the address of the other side before the tool has seen it.
    app.__call__ = watch_wsgi(app.__call__)
    init = app.__init__

    @passed_over
    @wraps(init)
    def created(self, *args, **more):
        init(self, *args, **more)
        quietly(announce, 'http')
    app.__init__ = created


def debugger(module: ModuleType) -> None:
    """Flask hands an error on to this one in debug mode: it writes the page of a 500."""
    module.DebuggedApplication.__call__ = watch_wsgi(module.DebuggedApplication.__call__)


def proxy(module: ModuleType) -> None:
    """`ProxyFix` puts into the request what its headers say about the sender."""
    call = module.ProxyFix.__call__

    @passed_over
    @wraps(call)
    def noted(self, environ, start_response):
        __traceback_hide__ = True                            # as in wsgi.py
        quietly(note_sender, environ)
        return call(self, environ, start_response)
    module.ProxyFix.__call__ = noted


def say_loaded(name: str, **more) -> None:
    try:
        announce(f'{name} {version(name)}', **more)
    except PackageNotFoundError:
        announce(name, **more)                               # it was copied into the app


_say_loaded = say_loaded                                     # until asgi.py and django_.py use the other name
