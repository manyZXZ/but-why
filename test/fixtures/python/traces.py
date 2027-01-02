"""Errors of an app on their way through what the tool stands in between. KIND: which framework. It prints for each error the frames that the error page of
Werkzeug or Django shows, whether the error is still the same one, and what Python itself and the log of the app write of it."""
import asyncio
import io
import json
import logging
import os
import socket
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler

KIND, out, log = os.environ['KIND'], {}, io.StringIO()
logging.basicConfig(stream=log, format='%(message)s')
raised = []                                                  # the errors of `fails`, for one case


def short(name):
    return name if name.startswith('<') else os.path.basename(name)


def page_of(error):
    """The frames on the page, as the framework finds them. The one of FastAPI and Starlette, with `debug=True`, shows every frame,
    whatever they say: there the rule of the two others counts."""
    if KIND == 'flask':
        from werkzeug.debug.tbtools import DebugTraceback
        return [(one.filename, one.name) for one in DebugTraceback(error).all_frames]
    if KIND == 'django':
        from django.views.debug import ExceptionReporter
        return [(one['filename'], one['function']) for one in ExceptionReporter(None, type(error), error, error.__traceback__).get_traceback_frames()]
    return [(frame.f_code.co_filename, frame.f_code.co_name) for frame, _ in traceback.walk_tb(error.__traceback__) if not frame.f_locals.get('__traceback_hide__')]


def note(name, error):
    log.seek(log.truncate(0))
    logging.getLogger('shop').error('it failed', exc_info=error)
    text = ''.join(traceback.format_exception(error))
    out[name] = {
        'page': [f'{short(file)}: {step}' for file, step in page_of(error)],
        'python': [f'{short(one.filename)}: {one.name}' for one in traceback.extract_tb(error.__traceback__)],
        'same': error is raised[0] if raised else type(error).__name__, 'logged': log.getvalue() == f'it failed\n{text}'}
    raised.clear()


def tried(name, step):
    try:
        step()
    except Exception as error:
        note(name, error)


def fails(*_, **__):
    raised.append(LookupError('no such shop'))
    raise raised[-1]


def on_flask():
    from flask import Flask
    from werkzeug.middleware.proxy_fix import ProxyFix
    from werkzeug.serving import WSGIRequestHandler, make_server
    from werkzeug.test import create_environ
    from werkzeug.wsgi import FileWrapper

    class Parts:
        def __init__(self, **steps):
            vars(self).update(steps)

        def __iter__(self):
            return getattr(self, 'begin', lambda: iter([b'<p>']))()

        def close(self):
            getattr(self, 'end', str)()

    def parts(environ, start_response):
        yield b'<!doctype html>'
        fails()

    def given(content):
        def serve(environ, start_response):
            start_response('200 OK', [('Content-Type', 'text/html')])
            return content(environ, start_response)
        return serve

    def writes(environ, start_response):
        start_response('200 OK', [('Content-Type', 'text/html')])(b'<!doctype html>')
        return []

    def begins_anew(environ, start_response):
        start_response('200 OK', [('Content-Type', 'text/html')])(b'<')
        return [] if start_response('200 OK', [('Content-Type', 'text/html')]) else None

    def file(environ, start_response):
        content = environ['wsgi.file_wrapper'](io.BytesIO(b'x'))
        content.close = fails
        start_response('200 OK', [('Content-Type', 'text/plain')])
        return content

    def ask(serve, start=lambda *_: str, around=lambda app: app):
        app = Flask('shop')
        app.wsgi_app = serve
        content = around(app)({**create_environ('/', 'http://localhost/', headers={'Sec-Fetch-Dest': 'document'}), 'REMOTE_ADDR': '127.0.0.1', 'wsgi.file_wrapper': FileWrapper}, start)
        try:
            for _ in content:
                pass
        finally:
            content.close()

    tried('at once', lambda: ask(fails))
    tried('behind a proxy', lambda: ask(fails, around=ProxyFix))
    tried('in a later part', lambda: ask(given(parts)))
    tried('as its parts begin', lambda: ask(given(lambda *_: Parts(begin=fails))))
    tried('at the end', lambda: ask(given(lambda *_: Parts(end=fails))))
    tried('at the end of a file', lambda: ask(file))
    tried('in the head, of the server', lambda: ask(given(parts), start=fails))
    tried('in what it writes, of the server', lambda: ask(writes, start=lambda *_: fails))
    tried('in what the tool has held back, of the server', lambda: ask(begins_anew, start=lambda *_: fails))
    tried('a wrong app', lambda: Flask('shop', instance_path='not/the/whole'))

    class Beside(BaseHTTPRequestHandler):
        def parse_request(self):
            return fails() if 'parse' in self.raw_requestline.decode() else super().parse_request()

    class Handler(WSGIRequestHandler, Beside):
        def run_wsgi(self):
            fails()

    for name in ('handle', 'parse'):
        server = make_server('127.0.0.1', 0, Flask('shop'), request_handler=Handler)
        server.handle_error = lambda *_, name=name: note(f'of a connection, {name}', sys.exc_info()[1])
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        with socket.create_connection(('127.0.0.1', server.server_port)) as connection:
            connection.sendall(f'GET /{name} HTTP/1.1\r\nHost: localhost\r\n\r\n'.encode())
            thread.join()
        server.server_close()


def on_uvicorn():
    import uvicorn
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    async def serve(scope, receive, send):
        fails()

    async def sends(scope, receive, send):
        await send({'type': 'http.response.start', 'status': 200, 'headers': [(b'content-type', b'text/html')]})
        await send({'type': 'http.response.body', 'body': b'<!doctype html>'})

    async def sends_data(scope, receive, send):
        await send({'type': 'http.response.start', 'status': 200, 'headers': [(b'content-type', b'application/json')]})

    async def refuses(message):
        fails()

    class Early(uvicorn.Server):
        """Has not read its settings, so that it can neither start nor stop."""

    def ask(app, send):
        scope = {'type': 'http', 'method': 'GET', 'path': '/', 'headers': [(b'host', b'localhost'), (b'sec-fetch-dest', b'document')],
                 'client': ('127.0.0.1', 1), 'server': ('127.0.0.1', 80)}
        asyncio.run(app(scope, None, send))

    if KIND == 'fastapi':
        from fastapi import FastAPI
        from starlette.applications import Starlette
        ways = (('at once', serve, None), ('of the server', sends, refuses), ('of the server, no page', sends_data, refuses))
        for make in (FastAPI, Starlette):
            tried(f'a wrong app, {make.__name__}', lambda: make(middleware=3))
            for name, one, send in ways:
                app = make()
                app.middleware_stack = one
                tried(f'{name}, {make.__name__}', lambda: ask(app, send))
    else:
        from asgiref.sync import sync_to_async
        from django.conf import settings
        from django.core.handlers.asgi import ASGIHandler
        from django.core.handlers.wsgi import WSGIHandler
        settings.configure(DEBUG=True, MIDDLEWARE=['no.such.Middleware'])
        tried('settings that are there already', settings.configure)
        tried('in a thread for Django', lambda: asyncio.run(sync_to_async(fails)()))
        tried('a wrong setting', WSGIHandler)
        tried('a wrong setting, asynchronous', ASGIHandler)
    tried('behind a proxy', lambda: ask(ProxyHeadersMiddleware(serve), None))
    tried('as the server starts', lambda: asyncio.run(Early(uvicorn.Config(serve)).startup()))
    tried('as the server stops', lambda: asyncio.run(Early(uvicorn.Config(serve)).shutdown()))

    async def connects():
        """Of a class of the app that makes the protocol of a connection."""
        loop, heard = asyncio.get_running_loop(), asyncio.Event()
        loop.set_exception_handler(lambda _, more: (note('of a connection', more['exception']), heard.set()))
        server = uvicorn.Server(uvicorn.Config(serve, port=0, http=fails, lifespan='off', log_config=None))
        serving = asyncio.ensure_future(server.serve())
        while not server.started:
            await asyncio.sleep(0.01)
        _, writer = await asyncio.open_connection(*server.servers[0].sockets[0].getsockname())
        await heard.wait()
        writer.close()
        server.should_exit = True
        await serving
    asyncio.run(connects())


on_flask() if KIND == 'flask' else on_uvicorn()
print(json.dumps(out))
