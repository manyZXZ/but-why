"""Watches an app that speaks WSGI (PEP 3333). What the server and the app say to each other stays as it is, but for the head and the script."""
import os
import re
import sys
from collections.abc import Callable, Iterable
from contextlib import suppress
from functools import wraps
from http import HTTPStatus
from types import FunctionType
from urllib.parse import quote

from . import own
from .context import current, enter, leave
from .guard import quietly
from .page import Visit

AS_IT_IS = "/:@!$&'()*+,;=~|[]"                              # what a browser does not encode in a path
REASONS = {one.value: one.phrase for one in HTTPStatus}
SENDER = 'but_why.sender'                                    # in the `environ` of a request
OF_SENDER = ('REMOTE_ADDR', 'SERVER_PORT', 'wsgi.url_scheme', 'HTTP_HOST', 'SCRIPT_NAME', 'PATH_INFO')

SENDERS = {'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'forwarded'}     # headers that say who has asked


def passed_over(function: Callable) -> Callable:
    """For what stands between an app and its framework. A warning of the framework points some frames up, to the line of the app. Python does not
    count a frame whose file has "importlib" and "_bootstrap" in its name, as in hooks.py."""
    code = function.__code__
    function.__code__ = code.replace(co_filename=f'<but_why/{os.path.basename(code.co_filename)}, passed over like importlib._bootstrap>')
    return function


def watch_wsgi(call: Callable) -> Callable:
    """Wraps the `__call__` of a class whose objects are apps. Of apps inside one another the outermost is watched."""
    @passed_over
    @wraps(call)
    def watched(self, environ, start_response):
        __traceback_hide__ = True                            # so Werkzeug and Django leave it out of their error pages. Each step that an error of the app can pass has this
        visit = quietly(_visit_of, environ) if current() is None else None
        if visit is None:
            return call(self, environ, start_response)
        given = quietly(_own_answer, visit, environ)
        if given:
            start_response(*given[:2])
            return given[2]
        file_wrapper = environ.get('wsgi.file_wrapper')
        answer = _Answer(visit, start_response)
        token = enter(visit.id)
        try:
            content = call(self, environ, answer.start)
        except BaseException:
            with suppress(Exception):                        # the app's error is the one that counts
                answer.let_go()
            visit.closed(500)
            raise
        finally:
            leave(token)
        is_file = isinstance(file_wrapper, type) and isinstance(content, file_wrapper)
        if is_file and answer.status is not None and visit.tag is None and not answer.rest:
            return answer.file(content)
        return (_Counted if hasattr(content, '__len__') else _Content)(answer, content)
    return watched


def note_sender(environ: dict) -> None:
    """Keeps what the server says about a request, before a `ProxyFix` around the whole app changes it. Of several the first one counts: each
    finds what the one before it has believed. It stays in the `environ`, which may come to more than one app."""
    if current() is None and SENDER not in environ:
        environ[SENDER] = {name: environ.get(name) for name in OF_SENDER}


def _visit_of(environ: dict) -> Visit:
    # The app may believe what the request says about its sender. The tool must not. Without its own note it takes the one of `ProxyFix`: the app
    # may have a copy of that class, or hand on a copy of the `environ` with only what it knows.
    given = {**environ, **(environ.get(SENDER) or environ.get('werkzeug.proxy_fix.orig') or {})}
    headers = [(key[5:].replace('_', '-'), value) for key, value in given.items() if key.startswith('HTTP_') and isinstance(value, str)]
    path = f"{given.get('SCRIPT_NAME') or ''}{given.get('PATH_INFO') or ''}".encode('latin-1', 'replace')
    port = str(given.get('SERVER_PORT'))
    client = given.get('REMOTE_ADDR') or ''
    # Uvicorn puts what the request says into the address before there is an `environ`, and nobody in here can see whether it did.
    if 'uvicorn.middleware.proxy_headers' in sys.modules and any(name.lower() in SENDERS for name, _ in headers):
        client = ''
    visit = Visit(given['REQUEST_METHOD'], quote(path, safe=AS_IT_IS) or '/', headers, client,
                  int(port) if port.isascii() and port.isdigit() else None, given.get('wsgi.url_scheme') or 'http')
    for name in visit.hidden:
        environ.pop(f"HTTP_{name.upper().replace('-', '_')}", None)
    return visit


def _own_answer(visit: Visit, environ: dict) -> tuple[str, list[tuple[str, str]], Iterable[bytes]] | None:
    if not visit.is_own:
        return None
    body = _body_of(environ) if own.takes_body(visit) else b''
    if body is None:
        return '400 Bad Request', [('content-type', 'text/plain')], ()     # the page has gone in the middle of its question
    status, headers, content = own.answer(visit, body)
    return f"{status} {REASONS.get(status, 'Unknown')}", headers, () if visit.method == 'HEAD' else content


def _body_of(environ: dict) -> bytes | None:
    """No more than is needed to see that it is too long. None: not all of it came."""
    try:
        wanted = min(max(int(environ.get('CONTENT_LENGTH') or 0), 0), own.QUESTION + 1)
        if environ.get('wsgi.input_terminated') and not wanted:
            return environ['wsgi.input'].read(own.QUESTION + 1)            # it came in pieces, and the server knows its end
        body = environ['wsgi.input'].read(wanted) if wanted else b''
    except Exception:
        return None                                          # whatever the server says about a broken connection
    return body if len(body) == wanted else None


class _Answer:
    """What the app says about its answer, on the way to the server."""

    def __init__(self, visit: Visit, start_response: Callable):
        self.visit = visit
        self.status: int | None = None                       # None: the server has no head yet
        self._line = ''                                      # the status as the app has given it
        self._start_response = start_response
        self._write: Callable | None = None
        self._has_begun = False                              # the app has given a part of its content: then a server takes no other head
        self._added = 0                                      # bytes: so much longer is the answer by its head than the app has said, for the script
        self.rest = b''                                      # what a page without the script gets at its end for that

    def start(self, status, headers, exc_info=None):
        """The `start_response` of the app. One that the server refuses is refused with the same error."""
        __traceback_hide__ = True
        visit, more = self.visit, () if exc_info is None else (exc_info,)
        if self._has_begun:
            self.let_go()                                    # so that it has the head, as without the tool
            return self._start_response(status, headers, *more)
        code = _code_of(status, headers)
        before, visit.tag, self._added = (visit.tag, self._added), None, 0
        changed = quietly(self._look_at_head, code, headers) if code else None
        try:
            self._write = self._start_response(status, headers if changed is None else changed, *more)
        except BaseException:
            visit.tag, self._added = before
            raise
        self.status, self._line = code, status
        return self.write

    def _look_at_head(self, status, headers):
        """Says how long the page is with the script, if the app says how long it is without: some servers keep a connection only then, and for
        each new one Django also connects to the database again."""
        changed, tag = self.visit.head(status, headers), self.visit.tag
        lengths = [value for name, value in headers if tag and name.lower() == 'content-length']
        if len(lengths) == 1 and re.fullmatch(r'\d{1,18}', lengths[0], re.A):
            length = int(lengths[0])
            self._added = len(tag) if length else 0          # an empty page gets no script
            changed.append(('content-length', str(length + self._added)))
        return changed

    def write(self, chunk):
        __traceback_hide__ = True
        piece = self.changed(chunk, False)
        if piece or not self.visit.is_undecided:
            self._write(piece)

    def let_go(self):
        """Writes what is held of a page that gets no further."""
        __traceback_hide__ = True
        rest = self.changed(b'', True)
        if rest:
            self._write(rest)

    def changed(self, chunk, last: bool):
        if not isinstance(chunk, bytes):
            return chunk                                     # the server says what is wrong with it
        self._has_begun = self._has_begun or chunk != b''
        piece = self.visit.body(chunk, last)
        if self.visit.instead is not None:
            if not self._take_back(self.visit.instead):
                self.rest = _nothing(self._added, piece)
            self.visit.instead = None
        if last and self.rest:
            piece, self.rest = piece + self.rest, b''
        return piece

    def _take_back(self, headers) -> bool:
        """The page takes no script: it gets the headers of the app. A server takes another head only with an error, as long as the first has not gone out.

        False: the first one stays. The server has sent it, or something in between takes no other. Uvicorn does not even say so, but it gives no `write`."""
        if self._write is None:
            return False
        error = ValueError('no script goes into this page')
        try:
            self._write = self._start_response(self._line, headers, (ValueError, error, None))
        except Exception:
            return False
        return True

    def file(self, content):
        """Without the script in it a file goes to the server as it is: it may have a faster way for one."""
        close = getattr(content, 'close', None)

        @passed_over
        def closed():
            __traceback_hide__ = True
            token = enter(self.visit.id)
            try:
                if close:
                    close()
            finally:
                leave(token)
                self.visit.closed(self.status)
        try:
            content.close = closed
        except Exception:
            self.visit.closed(self.status)                   # it takes no other `close`, so nobody hears of the end
        return content


def _nothing(length: int, page: bytes) -> bytes:
    """So many bytes for the end of a page that show nothing: a comment that nobody ends. Its mark is in the encoding of the page."""
    encoding = {b'\xff\xfe': 'utf-16-le', b'\xfe\xff': 'utf-16-be'}.get(page[:2], 'ascii')
    return '<!--'.encode(encoding).ljust(length) if length else b''


def _code_of(status, headers) -> int | None:
    """The number in the status. None: this is no head by the rules of WSGI. The server gets it as it is and says so."""
    is_right = (isinstance(status, str) and status[:3].isascii() and status[:3].isdigit() and isinstance(headers, list)
                and all(isinstance(one, tuple) and len(one) == 2 and isinstance(one[0], str) and isinstance(one[1], str) for one in headers))
    return int(status[:3]) if is_right else None


class _Content:
    """The content of the answer, with the script in it. Every step of the app in here runs in its request."""

    def __init__(self, answer: _Answer, content: Iterable[bytes]):
        self._answer, self._content = answer, content
        self._parts = None
        self._error: BaseException | None = None             # of the app, while the server gets what was held before it
        self._left = -1                                      # how many are still to come. Less than 0: nobody knows
        self._is_closed = False

    def __iter__(self):
        __traceback_hide__ = True
        try:
            self._parts = self._run(iter, self._content)
        except BaseException:
            with suppress(Exception):
                self._answer.let_go()                        # of a page that the app has written before
            raise
        return self

    def __next__(self):
        __traceback_hide__ = True
        if self._parts is None:
            iter(self)
        if self._error is not None:
            error, self._error = self._error, None
            try:
                raise error
            finally:
                del error                                    # it holds this frame: together they would keep everything of the app in it alive
        while True:
            try:
                part = self._run(next, self._parts)
            except BaseException as error:
                rest = self._answer.changed(b'', True)
                if not rest:
                    raise
                if not isinstance(error, StopIteration):
                    # Without the two steps of the tool, which would stand there twice.
                    self._error = error.with_traceback(getattr(error.__traceback__.tb_next, 'tb_next', None))
                return rest
            self._left -= 1
            piece = self._answer.changed(part, self._left == 0)
            if piece or not self._answer.visit.is_undecided:
                # An empty one too: the server must not wait for the app without a word. Only before the first two bytes of a page it does:
                # an empty first piece, which would send the head without the tool, sends nothing yet.
                return piece

    def close(self):
        __traceback_hide__ = True
        if self._is_closed:
            return
        self._is_closed, self._error = True, None            # an error holds the frames of the app, and all that is in them
        try:
            if hasattr(self._content, 'close'):
                self._run(self._content.close)
        finally:
            self._answer.visit.closed(self._answer.status)

    def __del__(self):
        """Werkzeug's server lets go of the content without a `close` when the browser has broken the connection. Then the app does not hear of it
        either, but a generator of the app ends here, and with it what it has to do in the end."""
        if self._is_closed:
            return
        try:
            token = enter(self._answer.visit.id)
            self._content = self._parts = None
            leave(token)
            self._answer.visit.closed(self._answer.status)
        except Exception:
            pass                                             # Python itself ends

    def _run(self, step: Callable, *args):
        __traceback_hide__ = True
        token = enter(self._answer.visit.id)
        try:
            return step(*args)
        except StopIteration:
            raise
        except BaseException:
            self._answer.status = 500
            raise
        finally:
            leave(token)


class _Counted(_Content):
    """Of a list a server takes the length: of one piece it knows how long the answer is. Without a length in the list there is none here."""

    def __init__(self, answer: _Answer, content: Iterable[bytes]):
        super().__init__(answer, content)
        self._left = len(content)

    def __len__(self) -> int:
        return len(self._content)


for _step in (*vars(_Answer).values(), *vars(_Content).values(), *vars(_Counted).values()):
    if isinstance(_step, FunctionType):
        passed_over(_step)
