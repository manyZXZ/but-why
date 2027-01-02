"""An app of FastAPI, or of Starlette alone, that gives its answers in all the ways an ASGI app can. APP says which one."""
import asyncio
import gzip
import os
import signal
import sqlite3
import sys
import tempfile
import threading
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from urllib.parse import parse_qs

import uvicorn
from starlette.applications import Starlette
from starlette.background import BackgroundTask
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from starlette.routing import Mount, Route
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
from uvicorn.protocols.http import h11_impl

PAGE = f'<!doctype html><html lang="en"><head><title>Shop</title></head><body>{"Coins 20 " * 200}<p>END</p></body></html>'.encode()
HTML, LENGTH, JSON = (b'content-type', b'text/html; charset=utf-8'), (b'content-length', str(len(PAGE)).encode()), (b'content-type', b'application/json')
DATED = [(b'etag', b'"v1"'), (b'last-modified', b'Sun, 27 Dec 2026 10:00:00 GMT'), (b'cache-control', b'no-cache')]
peer = [os.environ.get('PEER')]                              # who is at the other end of every connection, for uvicorn as it comes
kept = []                                                    # what the app never lets go
told = []                                                    # what ran behind an answer, or after it


def current():
    """The request of the tool that runs now. Without the tool there is none."""
    context = sys.modules.get('_but_why.context')
    return context and context.current()


def asked(scope, name):
    return parse_qs(scope['query_string'].decode(), keep_blank_values=True).get(name, [])


async def begin(send, *headers, status=200):
    await send({'type': 'http.response.start', 'status': status, 'headers': list(headers)})


async def give(send, part=b'', more=False):
    await send({'type': 'http.response.body', 'body': part, 'more_body': more})


def whole(*headers, status=200, content=PAGE):
    """Answers with this, in one piece."""
    async def answer(scope, receive, send):
        await begin(send, *headers, status=status)
        await give(send, content)
    return answer


async def parts(scope, receive, send):
    await begin(send, HTML)
    for part in asked(scope, 'part'):
        await give(send, part.encode(), True)
    await give(send)


async def counted(scope, receive, send):
    """The last piece says that it is the last one."""
    await begin(send, HTML)
    *first, last = asked(scope, 'part')
    for part in first:
        await give(send, part.encode(), True)
    await give(send, last.encode())


async def wide(scope, receive, send):
    """A page in UTF-16 whose header says something else, in pieces of the given lengths, with the rest at the end."""
    page = PAGE.decode().encode('utf-16')
    await begin(send, HTML, (b'content-length', str(len(page)).encode()), *DATED)
    for size in map(int, asked(scope, 'size')):
        await give(send, page[:size], True)
        page = page[size:]
    await give(send, page)


async def etag(scope, receive, send):
    if (b'if-none-match', b'"v1"') in scope['headers']:
        return await whole(status=304, content=b'')(scope, receive, send)
    await whole(HTML, *DATED)(scope, receive, send)


async def gzipped(scope, receive, send):
    takes = any(name == b'accept-encoding' and b'gzip' in value for name, value in scope['headers'])
    await (always_gzipped if takes else whole(HTML))(scope, receive, send)


always_gzipped = whole(HTML, (b'content-encoding', b'gzip'), content=gzip.compress(PAGE, mtime=0))


async def policy(scope, receive, send):
    await whole(HTML, *((b'content-security-policy', one.encode()) for one in asked(scope, 'is')), status=int(asked(scope, 'status')[0]))(scope, receive, send)


async def names(scope, receive, send):
    """The request headers that the app gets, as Starlette reads them."""
    await JSONResponse([name.decode() for name, _ in scope['headers']])(scope, receive, send)


async def client(scope, receive, send):
    await JSONResponse(scope['client'][0])(scope, receive, send)


async def raises(scope, receive, send):
    raise LookupError('no such shop')


async def raises_later(scope, receive, send):
    """After its head, and after each part that was asked for."""
    await begin(send, HTML)
    for part in asked(scope, 'part'):
        await give(send, part.encode(), True)
    raise LookupError('no such shop')


async def raises_after(scope, receive, send):
    """A task behind the answer that fails."""
    await whole(JSON, content=b'{}')(scope, receive, send)
    raise LookupError('no such shop')


async def no_head(scope, receive, send):
    await give(send, b'{}')


async def not_bytes(scope, receive, send):
    await begin(send, HTML, ('x-number', 20))
    await give(send, b'{}')


async def no_end(scope, receive, send):
    await begin(send, HTML)


async def begins_twice(scope, receive, send):
    await begin(send, HTML if b'page' in scope['query_string'] else JSON)
    await begin(send, HTML)


async def slow(scope, receive, send):
    await begin(send, HTML)
    await give(send, b'<!doctype html><html><head><title>', True)
    await asyncio.sleep(float(asked(scope, 'seconds')[0]))
    await give(send, b'Shop</title>')


async def echo(scope, receive, send):
    """Its question, piece by piece as it came."""
    body = b''
    while True:
        message = await receive()
        body += message.get('body', b'')
        if not message.get('more_body'):
            break
    await whole((b'content-type', b'text/plain'), content=body)(scope, receive, send)


async def until_it_leaves(scope, receive, send):
    """Goes on until the browser has gone, and tells what it has noticed of that."""
    name = asked(scope, 'id')[0]
    try:
        await begin(send, (b'content-type', b'text/plain'))
        await receive()
        gone = asyncio.create_task(receive())
        while not gone.done():
            await give(send, b'Coins ' * 1000, True)
            await asyncio.sleep(0.01)
        told.append([name, current(), (await gone)['type']])
    finally:
        told.append([name, current(), 'end'])


async def cancelled(scope, receive, send):
    """A part of the app is called off while it waits. It sees that as it always does."""
    async def work():
        try:
            await asyncio.sleep(20)
        except asyncio.CancelledError as error:
            told.append(['cancelled', current(), type(error).__name__])
            raise
    try:
        await asyncio.wait_for(work(), 0.02)
    except TimeoutError:
        await whole(JSON, content=b'"called off"')(scope, receive, send)


async def both_wait(scope, receive, send):
    """Two of them run at the same time, each between the steps of the other."""
    await begin(send, (b'content-type', b'text/plain'))
    for _ in range(3):
        await both.wait()
        await give(send, f'{current()}\n'.encode(), True)
    await give(send)


async def behind(scope, receive, send):
    """Is still at work when its answer has ended."""
    await whole(JSON, content=b'{}')(scope, receive, send)
    await asyncio.sleep(0.3)
    told.append(['behind', current()])


def first_of(shop, query):
    kept.append(shop.execute(query))
    return kept[-1].fetchone()[0]


async def unread(scope, receive, send):
    """Reads one row of three while its page goes out, and one in a task behind it."""
    shop = sqlite3.connect(asked(scope, 'file')[0], check_same_thread=False)
    shop.executescript('CREATE TABLE coins (id INTEGER PRIMARY KEY); INSERT INTO coins VALUES (1), (2), (3);')

    async def page():
        yield '<head><title>Shop</title>'
        yield str(first_of(shop, 'SELECT id FROM coins'))
    behind_it = BackgroundTask(first_of, shop, 'SELECT id FROM coins ORDER BY id')
    await StreamingResponse(page(), media_type='text/html', background=behind_it)(scope, receive, send)


async def log(scope, receive, send):
    await JSONResponse(told)(scope, receive, send)


async def pause(scope, receive, send):
    """How long the event loop was away at the longest, in ms, until somebody asks for `/stop`."""
    stop.clear()
    longest, last = 0, time.perf_counter()
    while not stop.is_set():
        await asyncio.sleep(0.002)
        now = time.perf_counter()
        longest, last = max(longest, now - last), now
    await JSONResponse(longest * 1000)(scope, receive, send)


async def in_the_pool(scope, receive, send):
    """Needs the one thread that this app has for `asyncio.to_thread`."""
    await JSONResponse(await asyncio.to_thread(lambda: 'done'))(scope, receive, send)


async def threads(scope, receive, send):
    await JSONResponse([thread.name for thread in threading.enumerate()])(scope, receive, send)


async def warns(scope, receive, send):
    """Where a warning of FastAPI points that it has for the line that made the app."""
    from fastapi import FastAPI
    with warnings.catch_warnings(record=True) as seen:
        warnings.simplefilter('always')
        FastAPI(root_path='/api')  # warned
    await JSONResponse([[os.path.basename(one.filename), one.lineno] for one in seen])(scope, receive, send)


async def process(scope, receive, send):
    await JSONResponse(os.getpid())(scope, receive, send)


async def ctrl_c(scope, receive, send):
    """As if somebody pressed it in the terminal, once for each `time`."""
    await whole(JSON, content=b'{}')(scope, receive, send)
    for _ in asked(scope, 'time'):
        signal.raise_signal(signal.SIGINT)


async def another_server(scope, receive, send):
    """This request starts one more server. From then on another computer is at the other end of every connection."""
    server = uvicorn.Server(uvicorn.Config(make('starlette'), host='127.0.0.1', port=0, http='h11', log_level='critical', forwarded_allow_ips='*'))
    kept.append(asyncio.create_task(server.serve()))
    while not server.started:
        await asyncio.sleep(0.01)
    peer[0] = '192.168.1.20'
    await JSONResponse(server.servers[0].sockets[0].getsockname()[1])(scope, receive, send)


async def stops(scope, receive, send):
    stop.set()
    await whole(JSON, content=b'{}')(scope, receive, send)


WAYS = {
    '/one': whole(HTML), '/length': whole(HTML, LENGTH), '/cookies': whole(HTML, LENGTH, (b'Set-Cookie', b'a=1'), (b'Set-Cookie', b'b=2')),
    '/memory': whole(HTML, content=memoryview(PAGE)), '/json': whole(JSON, content=b'{"coins": 20}'),
    '/attachment': whole(HTML, LENGTH, *DATED, (b'content-disposition', b'attachment; filename="report.html"')),
    '/exposing': whole(JSON, (b'x-but-why-request', b'of another'), (b'access-control-expose-headers', b'X-Total'), content=b'{}'),
    '/parts': parts, '/wide': wide, '/counted': counted, '/etag': etag, '/gzip': gzipped, '/always-gzip': always_gzipped, '/policy': policy, '/names': names, '/client': client, '/raises': raises,
    '/raises-later': raises_later, '/raises-after': raises_after, '/no-head': no_head, '/not-bytes': not_bytes, '/no-end': no_end, '/begins-twice': begins_twice,
    '/slow': slow, '/echo': echo, '/until-it-leaves': until_it_leaves, '/cancelled': cancelled, '/both': both_wait, '/behind': behind, '/unread': unread, '/log': log, '/pause': pause, '/stop': stops,
    '/in-the-pool': in_the_pool, '/threads': threads, '/warns': warns, '/process': process, '/ctrl-c': ctrl_c, '/another-server': another_server,
}


class Ways:
    """A middleware of the app that speaks with the server itself."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        way = scope['type'] == 'http' and WAYS.get(scope['path'])
        return await (way or self.app)(scope, receive, send)


# What a framework makes of its functions.

def in_thread(request):
    return JSONResponse(current())


async def in_loop(request):
    await asyncio.sleep(0)
    return JSONResponse(current())


def page(request):
    return HTMLResponse(PAGE)


def file(request):
    return FileResponse(PAGE_FILE)


def streamed(request):
    def lines():                                             # Starlette runs each step in a thread
        for _ in range(3):
            yield f'{current()}\n'

    async def after():
        told.append(['after', current()])
    return StreamingResponse(lines(), media_type='text/plain', background=BackgroundTask(after))


def streamed_page(request):
    async def lines():
        yield '<!doctype html><html>'
        await asyncio.sleep(0)
        yield f'<head>{current()}'
    return StreamingResponse(lines(), media_type='text/html')


def fails(request):
    return JSONResponse({'coins': 1 / 0})


@asynccontextmanager
async def lifespan(app):
    global both, stop
    both, stop = asyncio.Barrier(2), asyncio.Event()
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(1))
    told.append(['lifespan', current()])
    yield

ROUTES = [('/def', in_thread), ('/async', in_loop), ('/page', page), ('/file', file), ('/streamed', streamed), ('/streamed-page', streamed_page), ('/fails', fails)]


def make(kind, **more):
    if kind == 'starlette':
        return Starlette(routes=[Route(path, endpoint) for path, endpoint in ROUTES], **more)
    from fastapi import FastAPI
    app = FastAPI(**more)
    for path, endpoint in ROUTES:
        app.add_route(path, endpoint)

    @app.get('/items/{number}')
    def item(number: int):
        return {'number': number, 'request': current()}
    return app


class Server:
    """Stands for the server around the app: the test says who is at the other end, and what this server is like."""

    def __init__(self, app):
        self.app, self.trusting = app, ProxyHeadersMiddleware(app, trusted_hosts='*')

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'http':
            said = {name.decode(): value.decode() for name, value in scope['headers'] if name.startswith(b'x-test-')}
            scope['headers'] = [(name, value) for name, value in scope['headers'] if not name.startswith(b'x-test-')]
            if 'x-test-client' in said:
                scope['client'] = (said['x-test-client'], 5000) if said['x-test-client'] else None
            if 'x-test-port' in said:
                scope['server'] = ('localhost', int(said['x-test-port']))
            scope['scheme'] = said.get('x-test-scheme', scope['scheme'])
            if 'x-test-root' in said:                        # as uvicorn with `--root-path`
                scope['root_path'] = said['x-test-root']
                scope['path'], scope['raw_path'] = scope['root_path'] + scope['path'], scope['root_path'].encode() + scope['raw_path']
            if 'x-test-own-way' in said:                     # an app behind a middleware of its own that goes by what the request says
                scope['client'] = (dict(scope['headers'])[b'x-forwarded-for'].decode(), 5000)
                return await self.app(scope, receive, send)
        await self.trusting(scope, receive, send)


if __name__ == '__main__':
    kind = os.environ['APP']
    with tempfile.TemporaryDirectory() as folder:
        PAGE_FILE = os.path.join(folder, 'page.html')
        with open(PAGE_FILE, 'wb') as written:
            written.write(PAGE)
        app = make(kind, lifespan=lifespan)
        app.add_middleware(Ways)
        app.router.routes.append(Mount('/inner', make(kind)))
        where = {'host': 'localhost', 'port': int(os.environ['PORT']), 'http': 'h11', 'log_level': 'critical'}
        if peer[0]:
            h11_impl.get_remote_addr = lambda transport: (peer[0], 5000)
            behind = ProxyHeadersMiddleware(app, trusted_hosts='*') if os.environ.get('TWICE') else app
            uvicorn.run(behind, forwarded_allow_ips='*', **where)
        else:
            uvicorn.run(Server(app), proxy_headers=False, **where)
