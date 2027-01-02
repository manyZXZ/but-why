"""The same app on the server of each framework, for the lines that the server writes. SERVER: which one. WAY: how the app sets up its log."""
import asyncio
import logging
import logging.config
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVER, WAY, PORT = os.environ['SERVER'], os.environ.get('WAY', ''), int(os.environ['PORT'])
OWN_FORM = '%(levelname)s|%(name)s|%(filename)s:%(lineno)d|%(funcName)s|%(message)s'


def status_of(path):
    return {'/missing': 404, '/last': 404, '/fails': 500}.get(path, 200)


class Seen(logging.Filter):
    """A filter of the app, which sees every line before it is written."""

    def filter(self, record):
        print('seen', record.getMessage(), flush=True)
        return True


def turned_off(path):
    """`/off`: from here on the tool lets the app through, as after an error of its own."""
    if path.endswith('/off') and '_but_why.guard' in sys.modules:
        sys.modules['_but_why.guard'].turn_off('a test')


def by_hand():
    """Lines of the app in the log of the server, in forms of their own."""
    log = logging.getLogger('uvicorn.access')
    log.info('by hand')
    log.info('by hand: %(path)s', {'path': '/__but-why/api/last'})
    log.info('by hand: %s %s %s', 1, 2, '/__but-why/api/last')
    log.info('by hand: %s %s %s %s %s', 1, 2, 3, 4, 5)


async def asgi(scope, receive, send):
    if scope['type'] == 'lifespan':
        while (message := await receive())['type'] != 'lifespan.shutdown':
            await send({'type': 'lifespan.startup.complete'})
        return await send({'type': 'lifespan.shutdown.complete'})
    turned_off(scope['path'])
    if scope['path'] == '/by-hand':
        by_hand()
    await send({'type': 'http.response.start', 'status': status_of(scope['path'].removeprefix(scope['root_path'])), 'headers': [(b'content-length', b'2')]})
    await send({'type': 'http.response.body', 'body': b'{}'})


async def twice(uvicorn, config):
    """One server after the other with the same settings, which say what makes the connections."""
    made = []
    for is_last in (False, True):
        config.port = PORT if is_last else 0                 # the test asks the second one
        server = uvicorn.Server(config)
        serving = asyncio.ensure_future(server.serve())
        while not server.started:
            await asyncio.sleep(0.01)
        made.append(config.http_protocol_class)
        server.should_exit = not is_last
        if is_last:
            print('made by', made[0].__module__, made[0].__qualname__, 'both times' if made[0] is made[1] else 'once', flush=True)
        await serving


def on_uvicorn():
    import uvicorn

    def set_up():
        """Switches off every logger that is there already, as it does unless an app says something else."""
        logging.config.dictConfig({'version': 1, 'formatters': {'own': {'format': OWN_FORM}}, 'handlers': {'own': {'class': 'logging.StreamHandler', 'formatter': 'own'}},
                                   'root': {'handlers': ['own'], 'level': 'INFO'}})

    class Late(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            set_up()
    if WAY == 'late':
        return Late(uvicorn.Config(asgi, port=PORT, log_config=None)).run()
    set_up()
    if WAY == 'again':
        return asyncio.run(twice(uvicorn, uvicorn.Config(asgi, port=PORT, log_config=None)))
    uvicorn.run(asgi, port=PORT, log_config=None, root_path='/shop' if WAY == 'below' else '')


def on_werkzeug():
    from flask import Flask, request
    from werkzeug.serving import WSGIRequestHandler

    class Own(WSGIRequestHandler):
        """Writes its lines itself and asks nobody."""

        def log_request(self, code='-', size='-'):
            print('own line:', self.requestline, code, flush=True)

    class Around(WSGIRequestHandler):
        def log_request(self, code='-', size='-'):
            super().log_request(f'{code} around', size)

    class Beside(BaseHTTPRequestHandler):
        """Stands behind the one of Werkzeug, and before the one of Python that both come from."""
        passed = ()

        def handle_one_request(self):
            self.passed = ('one',)
            super().handle_one_request()

        def parse_request(self):
            self.passed += ('parse',)
            return super().parse_request()

    class Named(WSGIRequestHandler, Beside):
        """Writes its line with the name of what it gives, and its answer in steps of its own."""

        def log_request(self, code='-', size='-'):
            self.log('info', '%s %s by way of %s', self.requestline, code, self.passed)

        def send_response(self, code, message=None):
            self.log_request(code=code)
            self.send_response_only(code, message)
            self.send_header('Date', self.date_time_string())

    class Borrowed(BaseHTTPRequestHandler):
        """Of a server without Werkzeug: it has only taken two methods from there."""
        parse_request, handle_one_request = WSGIRequestHandler.parse_request, WSGIRequestHandler.handle_one_request

        def do_GET(self):
            self.send_response(status_of(self.path))
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'{}')
        do_POST = do_GET

    if WAY == 'borrowed':
        return ThreadingHTTPServer(('127.0.0.1', PORT), Borrowed).serve_forever()
    if WAY == 'format':
        logging.basicConfig(format=OWN_FORM, level='INFO')
        logging.getLogger('werkzeug').addFilter(Seen())
    app = Flask('logs_app')

    @app.route('/', defaults={'path': ''}, methods=['GET', 'POST'])
    @app.route('/<path:path>', methods=['GET', 'POST'])
    def any_path(path):
        turned_off(request.path)
        return '{}', status_of(request.path)
    app.run(port=PORT, debug=WAY == 'debug', request_handler={'own': Own, 'around': Around, 'named': Named}.get(WAY))


def view(request):
    from django.http import HttpResponse
    turned_off(request.path)
    return HttpResponse('{}', status=status_of(request.path), headers={'Content-Length': '2'})  # so that the connection stays


def on_django():
    from django.conf import settings
    from django.core.management import execute_from_command_line
    from django.core.servers import basehttp
    from django.urls import re_path
    global urlpatterns
    urlpatterns = [re_path('', view)]
    own = {'version': 1, 'disable_existing_loggers': False, 'formatters': {'own': {'format': OWN_FORM}}, 'filters': {'seen': {'()': Seen}},
           'handlers': {'own': {'class': 'logging.StreamHandler', 'formatter': 'own'}},
           'loggers': {'django.server': {'handlers': ['own'], 'level': 'WARNING', 'filters': ['seen']}}}
    settings.configure(DEBUG=True, ROOT_URLCONF=__name__, STATIC_URL='static/', INSTALLED_APPS=[] if WAY == 'bare' else ['django.contrib.staticfiles'],
                       LOGGING=own if WAY == 'format' else {})

    class OnObject(basehttp.WSGIRequestHandler):
        """Has its way of writing a line not in the class, but on each object."""

        def setup(self):
            super().setup()
            self.log_request = lambda code='-', size='-': print('own line:', self.requestline, code, flush=True)

    class Whole(basehttp.WSGIRequestHandler):
        """Takes a request in a way of its own, without the one of Django."""

        def handle_one_request(self):
            self.raw_requestline = self.rfile.readline(65537)
            if self.parse_request():
                answer = basehttp.ServerHandler(self.rfile, self.wfile, self.get_stderr(), self.get_environ())
                answer.request_handler = self
                answer.run(self.server.get_app())
    basehttp.WSGIRequestHandler = {'object': OnObject, 'whole': Whole}.get(WAY, basehttp.WSGIRequestHandler)
    execute_from_command_line([sys.argv[0], 'runserver', f'127.0.0.1:{PORT}', *(['--nostatic'] if WAY == 'nostatic' else []), *([] if WAY == 'reload' else ['--noreload'])])


if __name__ == '__main__':
    {'uvicorn': on_uvicorn, 'werkzeug': on_werkzeug, 'django': on_django}[SERVER]()
