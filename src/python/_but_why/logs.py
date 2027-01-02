"""A server writes a line for each request. Those of the tool do not belong among the ones of the app: its log reads as without the tool."""
import logging
from contextlib import suppress
from functools import wraps
from types import ModuleType

from .guard import is_on
from .policy import OWN, is_own
from .wsgi import passed_over

_beginnings: set[str] = set()                                # of the tool's paths as uvicorn writes them: with `--root-path` that stands before each


def uvicorn(module: ModuleType) -> None:
    """Its lines go through a logger, which it asks for with each connection. That one is not touched before: an app that sets up its log switches
    off every logger that is there by then, also when the server runs already, and without the tool this one comes only later."""
    startup = module.Server.startup

    @passed_over
    @wraps(startup)
    async def started(self, *args, **more):
        __traceback_hide__ = True                            # as in wsgi.py
        with suppress(Exception):
            _beginnings.add(self.config.root_path + OWN)
            self.config.http_protocol_class = _filtered(self.config.http_protocol_class)
        await startup(self, *args, **more)
    module.Server.startup = started


def _filtered(make):
    """What makes the protocol of a connection. An app can read its name in the settings, and start many servers with the same ones."""
    if hasattr(make, 'puts_filter'):
        return make

    @passed_over
    @wraps(make, updated=())
    def made(*args, **more):
        __traceback_hide__ = True
        protocol = make(*args, **more)
        with suppress(Exception):
            filters = logging.getLogger('uvicorn.access').filters
            if _is_of_app not in filters:
                filters.insert(0, _is_of_app)                # a filter of the app must not see the line either
        return protocol
    made.puts_filter = True
    return made


@passed_over
def _is_of_app(record: logging.LogRecord) -> bool:
    try:
        _, _, path, _, _ = record.args
        return not (path.startswith(tuple(_beginnings)) and is_on())
    except Exception:
        return True                                          # the app has written it, in a form of its own


def handler(module: ModuleType) -> None:
    """Werkzeug's server and the one of Django write their line in a method of the object that stands for a connection, and an app can have a class
    of its own for that. So the object gets an empty method, for as long as its request is one of the tool."""
    kind = module.WSGIRequestHandler
    parse, handle = _method(kind, 'parse_request'), _method(kind, 'handle_one_request')

    @passed_over
    @wraps(kind.parse_request)
    def parsed(self):
        __traceback_hide__ = True
        _speak(self)                                         # the connection goes on with another request
        is_good = parse(self)
        with suppress(Exception):
            if is_good and isinstance(self, kind) and is_own(self.path) and is_on() and 'log_request' not in vars(self):
                self.log_request = _nothing
        return is_good

    @passed_over
    @wraps(kind.handle_one_request)
    def handled(self):
        __traceback_hide__ = True
        try:
            return handle(self)
        finally:
            _speak(self)                                     # the next line may be too long to be parsed, and that is written too
    kind.parse_request, kind.handle_one_request = parsed, handled


def _method(kind: type, name: str):
    """The one that `kind` has itself, or else whichever comes next for the object: an app's class can have another one beside `kind`, or be of another
    kind and have borrowed no more than this method."""
    def following(self):
        __traceback_hide__ = True
        return getattr(super(kind, self), name)() if isinstance(self, kind) else getattr(super(kind, kind), name)(self)
    return vars(kind).get(name) or passed_over(following)


def _speak(connection) -> None:
    with suppress(Exception):
        if vars(connection).get('log_request') is _nothing:
            del connection.log_request


def _nothing(*_, **__) -> None:
    pass
