"""A Flask app that gives its answers in all the ways a WSGI app can. SERVER says what it runs on."""
import gzip
import io
import json
import logging
import os
import sys
import threading
import time
import warnings
from contextlib import contextmanager
from importlib.util import module_from_spec, spec_from_file_location
from socketserver import TCPServer, ThreadingMixIn
from urllib.parse import parse_qs
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer
from wsgiref.validate import validator

from flask import Flask, Response, request, send_file
from flask.json.provider import DefaultJSONProvider
from werkzeug.middleware import proxy_fix
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.serving import run_simple
from werkzeug.wsgi import wrap_file

PAGE = f'<!doctype html><html lang="en"><head><title>Shop</title></head><body>{"Coins 20 " * 200}<p>END</p></body></html>'.encode()
HTML, LENGTH, JSON = ('Content-Type', 'text/html; charset=utf-8'), ('Content-Length', str(len(PAGE))), ('Content-Type', 'application/json')
PORT = int(os.environ['PORT'])


def current():
    """The request of the tool that runs now. Without the tool there is none."""
    context = sys.modules.get('_but_why.context')
    return context and context.current()


def asked(environ, name):
    return parse_qs(environ['QUERY_STRING'], keep_blank_values=True).get(name, [])


def whole(*headers, status='200 OK', content=PAGE):
    """Answers with this, in one piece."""
    def answer(environ, start_response):
        start_response(status, list(headers))
        return () if environ['REQUEST_METHOD'] == 'HEAD' else [content]
    return answer


def parts(environ, start_response):
    """Begins its answer when somebody reads it."""
    start_response('200 OK', [HTML])
    for part in asked(environ, 'part'):
        yield part.encode()


def counted(environ, start_response):
    start_response('200 OK', [HTML])
    return [part.encode() for part in asked(environ, 'part')]


def written(environ, start_response):
    """All but the last piece goes through `write`, as in old apps."""
    write = start_response('200 OK', [HTML])
    *first, last = asked(environ, 'part')
    for part in first:
        write(part.encode())
    return [last.encode()] if last else []


def again(environ, start_response):
    """Finds out that something is wrong after it has begun: after as much of its content as was asked for."""
    write = start_response('200 OK', [HTML, LENGTH])
    for part in asked(environ, 'part'):
        write(part.encode())
    try:
        raise LookupError('no such shop')
    except LookupError:
        start_response('500 Oh no', [JSON, ('Content-Length', '4')], sys.exc_info())
    return [b'null']


def anew(environ, start_response):
    """Calls `start_response` twice without a reason."""
    start_response('200 OK', [HTML])
    try:
        start_response('200 OK', [JSON])
    except AssertionError as error:
        return [f'<head>{type(error).__name__}'.encode()]
    return [b'{}']


def wide(environ, start_response):
    """A page in UTF-16 whose header says something else, in pieces of the given lengths, with the rest at the end."""
    page, sizes = PAGE.decode().encode('utf-16'), [int(size) for size in asked(environ, 'size')]
    write = start_response('200 OK', [HTML, ('Content-Length', str(len(page))), ('ETag', '"w1"')])
    pieces = [page[sum(sizes[:n]):sum(sizes[:n + 1])] for n in range(len(sizes))] + [page[sum(sizes):]]
    if asked(environ, 'file'):
        write(pieces[0])
        return wrap_file(environ, io.BytesIO(b''.join(pieces[1:])))
    if asked(environ, 'write'):
        for piece in pieces:
            write(piece)
        return []
    return pieces if asked(environ, 'list') else iter(pieces)


def said(environ, start_response):
    """Says every `length` that is asked for, right or wrong. `how`: its pieces come as a `list`, through `write`, or each as a `bytearray`."""
    how, pieces = asked(environ, 'how'), [part.encode() for part in asked(environ, 'part')]
    if 'bytearray' in how:
        pieces = [bytearray(piece) for piece in pieces]
    write = start_response('200 OK', [HTML, *(('Content-Length', length) for length in asked(environ, 'length'))])
    if 'write' in how:
        for piece in pieces:
            write(piece)
        return []
    return pieces if 'list' in how else iter(pieces)


def a_file(*headers):
    def answer(environ, start_response):
        start_response('200 OK', list(headers))
        return wrap_file(environ, File(), 1000)
    return answer


class File:
    def __init__(self):
        self.read = io.BytesIO(PAGE).read

    def close(self):
        closed.append(['file', current()])


def etag(environ, start_response):
    if environ.get('HTTP_IF_NONE_MATCH') == '"v1"':
        start_response('304 NOT MODIFIED', [])
        return []
    start_response('200 OK', [HTML, ('ETag', '"v1"'), ('Last-Modified', 'Sun, 27 Dec 2026 10:00:00 GMT'), ('Cache-Control', 'no-cache')])
    return [PAGE]


def gzipped(environ, start_response):
    if 'gzip' not in environ.get('HTTP_ACCEPT_ENCODING', ''):
        return whole(HTML)(environ, start_response)
    return whole(HTML, ('Content-Encoding', 'gzip'), content=gzip.compress(PAGE, mtime=0))(environ, start_response)


def policy(environ, start_response):
    start_response(f'{asked(environ, "status")[0]} Status', [HTML, *(('Content-Security-Policy', one) for one in asked(environ, 'is'))])
    return [PAGE]


def headers(environ, start_response):
    start_response('200 OK', [JSON])
    return [json.dumps({name: value for name, value in sorted(environ.items()) if name.startswith('HTTP_')}).encode()]


def raises(environ, start_response):
    raise LookupError('no such shop')


def raises_later(environ, start_response):
    start_response('200 OK', [HTML, *(('Content-Length', length) for length in asked(environ, 'length'))])
    for part in asked(environ, 'part'):
        yield part.encode()
    raise LookupError('no such shop')


def corrects_later(environ, start_response):
    """Tells the server of an error after it has given its first pieces, and then goes on."""
    start_response('200 OK', [HTML, *(('Content-Length', length) for length in asked(environ, 'length'))])
    for part in asked(environ, 'part'):
        yield part.encode()
    try:
        raise LookupError('no such shop')
    except LookupError:
        start_response('500 Oh no', [JSON, ('Content-Length', '4')], sys.exc_info())
    yield b'null'


def raises_written(environ, start_response):
    """Gives its content through `write`, and then comes to nothing."""
    write = start_response('200 OK', [HTML])
    for part in asked(environ, 'part'):
        write(part.encode())
    if asked(environ, 'none'):
        return None
    raise LookupError('no such shop')


def not_a_list(environ, start_response):
    start_response('200 OK', ((HTML),))
    return [b'{}']


def not_text(environ, start_response):
    start_response('200 OK', [HTML, ('X-Number', 20)])
    return [b'{}']


def no_bytes(environ, start_response):
    start_response('200 OK', [HTML])
    yield '<head>'


def nothing(environ, start_response):
    start_response('200 OK', [HTML])


closed = []                                                  # what was closed, in this order
both = threading.Barrier(2, timeout=20)


class Told:
    """Says in which request each step runs. `id` names it in `closed`."""

    def __init__(self, environ, start_response):
        self.name, self.left = asked(environ, 'id')[0], int(asked(environ, 'parts')[0])
        self.start_response = start_response

    def __iter__(self):
        self.start_response('200 OK', [('Content-Type', 'text/plain')])
        return self

    def __next__(self):
        if not self.left:
            raise StopIteration
        self.left -= 1
        time.sleep(0.05)
        return f'{current()}\n'.encode() + b' ' * 100_000

    def close(self):
        closed.append([self.name, current()])


def waits(environ, start_response):
    """Two of them run at the same time, each between the steps of the other."""
    start_response('200 OK', [('Content-Type', 'text/plain')])
    for _ in range(3):
        both.wait()
        yield f'{current()}\n'.encode()


def in_thread(environ, start_response):
    start_response('200 OK', [JSON])
    found = []
    thread = threading.Thread(target=lambda: found.append(current()))
    thread.start()
    thread.join()
    return [json.dumps([current(), *found]).encode()]


def slow(environ, start_response):
    """The same piece so many times, then nothing for a second."""
    start_response('200 OK', [HTML])
    for _ in range(int(asked(environ, 'times')[0])):
        yield asked(environ, 'part')[0].encode()
    time.sleep(1)
    yield b'Shop</title>'


def generated(environ, start_response):
    """Has something to do in the end, also when nobody reads it to the end."""
    start_response('200 OK', [('Content-Type', 'text/plain')])
    try:
        while True:
            yield b' ' * 100_000
            time.sleep(0.02)
    finally:
        closed.append(['generated', current()])


def unread(environ, start_response):
    """Keeps a result that it has not read to the end. `Statement` is what every driver tells the tool with."""
    driver = sys.modules['_but_why.statement']
    result = driver.Statement(driver.Session('sqlite'), 'SELECT name FROM item', (), (None, None))
    result.fields(['name'], None)
    result.row(['Pen'])
    kept.append(result)
    start_response('200 OK', [('Content-Type', 'text/plain')])
    return [b'one of them']


kept = []


class Old(DefaultJSONProvider):
    """Warns the line that makes the app, as a framework does of something that will go."""

    def __init__(self, app):
        super().__init__(app)
        warnings.warn('this will go', DeprecationWarning, stacklevel=4)


class Made(Flask):
    json_provider_class = Old


@contextmanager
def noting(told, module=''):
    """Notes the file and the line that each warning points to. `module`: only the ones for it, as an app filters them."""
    with warnings.catch_warnings(record=True) as all_of_them:
        warnings.simplefilter('ignore')
        warnings.filterwarnings('always', module=module)
        yield
    told.append([[os.path.basename(one.filename), one.lineno] for one in all_of_them])


def warns(environ, start_response):
    """Where warnings point: to who makes an app, who calls one, who begins an answer and who reads one."""
    told = []
    with noting(told, '__main__'):
        Made('made')
    with noting(told):
        warnings.warn('for who calls the app', stacklevel=5)
    with noting(told):
        start_response('200 OK', [JSON])
    return warns_later(told)


def warns_later(told):
    with noting(told):
        warnings.warn('for who reads the answer', stacklevel=2)
    yield json.dumps(told).encode()


def show_closed(environ, start_response):
    start_response('200 OK', [JSON])
    return [json.dumps(closed).encode()]


def inner(environ, start_response):
    """Asks another app in the same process, as a dispatcher does."""
    return other({**environ, 'PATH_INFO': '/json'}, start_response)


routes = {
    '/one': whole(HTML), '/length': whole(HTML, LENGTH), '/cookies': whole(HTML, LENGTH, ('Set-Cookie', 'a=1'), ('Set-Cookie', 'b=2')),
    '/attachment': whole(HTML, LENGTH, ('Content-Disposition', 'attachment; filename="report.html"'), ('ETag', '"r1"')),
    '/always-gzip': whole(HTML, ('Content-Encoding', 'gzip'), content=gzip.compress(PAGE, mtime=0)), '/json': whole(JSON, content=b'{"html":"<head>"}'),
    '/exposing': whole(JSON, ('Access-Control-Expose-Headers', 'X-Total'), ('X-But-Why-Request', 'of another server'), content=b'{}'),
    '/parts': parts, '/counted': counted, '/written': written, '/again': again, '/anew': anew, '/file': a_file(('Content-Type', 'text/plain'), LENGTH),
    '/html-file': a_file(HTML, LENGTH), '/etag': etag, '/gzip': gzipped, '/policy': policy, '/headers': headers, '/raises': raises, '/raises-later': raises_later,
    '/raises-written': raises_written, '/corrects-later': corrects_later,
    '/not-a-list': not_a_list, '/not-text': not_text, '/no-bytes': no_bytes, '/nothing': nothing, '/told': Told, '/waits': waits, '/thread': in_thread,
    '/slow': slow, '/generated': generated, '/unread': unread, '/warns': warns, '/wide': wide, '/said': said, '/closed': show_closed, '/inner': inner,
}

app, other = Flask(__name__), Flask('other')


@app.route('/flask/page')
def page():
    answer = Response(PAGE, mimetype='text/html')
    answer.set_etag('v1')
    answer.call_on_close(lambda: closed.append(['page', current()]))
    return answer.make_conditional(request)


@app.route('/flask/stream')
def stream():
    return Response((part for part in (b'<!doctype html>', b'<html><head>', f'{current()}'.encode())), mimetype='text/html')


@app.route('/flask/file')
def file():
    return send_file(io.BytesIO(PAGE), mimetype='text/html', download_name='page.html')


@app.route('/flask/error')
def error():
    return f'{1 // 0}'


@app.route('/flask/form', methods=['POST'])
def form():
    return request.form


@app.route('/flask/päge')
def named():
    return request.path


def routed(flask):
    return lambda environ, start_response: routes.get('/policy' if environ['PATH_INFO'].startswith('/policy/') else environ['PATH_INFO'], flask)(environ, start_response)


app.wsgi_app = ProxyFix(routed(app.wsgi_app), x_host=1)      # as behind a proxy: inside of the app everybody seems to be who they say
other.wsgi_app = routes['/json']


def copy_of_fix():
    """An app may have a `ProxyFix` of its own, taken from Werkzeug."""
    spec = spec_from_file_location('werkzeug.middleware.own_fix', proxy_fix.__file__)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ProxyFix


OwnFix = copy_of_fix()


def fixed(server, how):
    """Believes what the request says about its sender. `how`: so many times, with an `own` copy, with the notes of others `lost` behind it, or twice
    and with this app `second`: another one had the same request before."""
    if how == 'second':
        def after(environ, start):
            getattr(other(environ, lambda *given: None), 'close', list)()
            return server(environ, start)
        return ProxyFix(ProxyFix(after, x_host=1), x_host=1)
    if how == 'own':
        return OwnFix(server, x_host=1)
    if how == 'lost':
        return ProxyFix(lambda environ, start: server({name: value for name, value in environ.items() if not name.startswith('but_why')}, start), x_host=1)
    for _ in range(int(how or 0)):
        server = ProxyFix(server, x_host=1)
    return server


def outside(server):
    """In front of the app, what the test says about the other side takes the place of what the server has found out."""
    def call(environ, start_response):
        told = {name: environ.pop(f'HTTP_X_TEST_{name}', None) for name in ('CLIENT', 'PORT', 'SCHEME', 'SCRIPT', 'FIX', 'BROKEN', 'WARNS', 'ONCE', 'FOOT')}
        for name, key in (('CLIENT', 'REMOTE_ADDR'), ('PORT', 'SERVER_PORT'), ('SCHEME', 'wsgi.url_scheme'), ('SCRIPT', 'SCRIPT_NAME')):
            if told[name] is not None:
                environ[key] = told[name]
        behind = fixed(server, told['FIX'])
        if told['ONCE']:                                     # a middleware that knows nothing of the third argument, as many do
            return behind(environ, lambda status, headers, exc_info=None: start_response(status, headers))
        if told['FOOT']:
            return footed(behind, environ, start_response, told['FOOT'])
        if told['WARNS']:
            return behind(environ, warning(start_response))
        return broken(behind, environ, start_response) if told['BROKEN'] else behind(environ, start_response)
    return call


def footed(app, environ, start_response, how):
    """A middleware that adds a line to each page and says the new length, by the name that the framework uses for it."""
    said, written = [], []

    def start(status, headers, exc_info=None):
        said[:] = status, headers
        return written.append
    content = app(environ, start)
    page = b''.join(content)
    if hasattr(content, 'close'):
        content.close()
    page = b''.join([*written, page, b'' if how == 'missing' else b'<!-- foot -->'])
    status, headers = said
    if how == 'others':
        headers = [*((name, value) for name, value in headers if name != 'Content-Length'), ('Content-Length', str(len(page)))]
    elif how == 'dict' or 'Content-Length' not in dict(headers):
        headers = [*{**dict(headers), 'Content-Length': str(len(page))}.items()]
    start_response(status, headers)
    return [page]


def warning(start_response):
    def start(*given):
        warnings.warn('for who begins the answer', stacklevel=2)
        return start_response(*given)
    return start


def broken(app, environ, start_response):
    """Nothing can be written any more. Answers with the name of the error that the server gets."""
    def write(chunk):
        raise ConnectionError('the browser has gone')

    def start(*given):
        start_response(*given)
        return write
    try:
        return app(environ, start)
    except Exception as error:
        return [type(error).__name__.encode()]


class Server(ThreadingMixIn, WSGIServer):
    daemon_threads = True

    def server_bind(self):
        TCPServer.server_bind(self)                          # without the search for a name of this computer
        self.server_name, self.server_port = self.server_address[:2]
        self.setup_environ()


class Handler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


if __name__ == '__main__':
    kind = os.environ['SERVER']
    logging.getLogger('werkzeug').setLevel(logging.ERROR)
    if kind in ('werkzeug', 'debug'):
        if kind == 'debug':
            from werkzeug.debug import DebuggedApplication
            app.debug = True
            app = DebuggedApplication(app, evalex=True)
        run_simple('127.0.0.1', PORT, outside(app), threaded=True)
    elif kind in ('uvicorn', 'asgiref'):
        sys.path.append(os.environ['PACKAGES'])
        import uvicorn
        from asgiref.wsgi import WsgiToAsgi
        from uvicorn.protocols.http import h11_impl
        h11_impl.get_remote_addr = lambda transport: (os.environ['PEER'], 50_000)
        uvicorn.run(app if kind == 'uvicorn' else WsgiToAsgi(app), host='127.0.0.1', port=PORT, interface='wsgi' if kind == 'uvicorn' else 'asgi3', http='h11', ws='none',
                    lifespan='off', log_level='error', forwarded_allow_ips='*')
    else:
        with Server(('127.0.0.1', PORT), Handler) as server:
            server.set_app(outside(validator(app) if kind == 'validated' else app))
            server.serve_forever()
