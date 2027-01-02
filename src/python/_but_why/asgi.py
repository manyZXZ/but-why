"""Watches an app that speaks ASGI. What the server and the app say to each other stays as it is, but for the head and the script."""
import asyncio
from collections.abc import Callable
from functools import wraps
from threading import Thread
from types import ModuleType
from urllib.parse import quote

from . import own
from .context import current, enter, leave
from .frameworks import say_loaded
from .guard import quietly
from .link import Leash, announce, current_collector
from .page import Visit
from .policy import is_api, is_own, may_enter
from .statement import finish
from .wsgi import AS_IT_IS, SENDERS, passed_over

_open: set[str] = set()                                      # the requests whose answer has not ended
_questions: set[asyncio.Future] = set()                      # what becomes of those of a page that may wait for the collector
_ending: list[asyncio.AbstractEventLoop] = []                # those of servers that stop, one for each server
# In the scope of a request, on its way to the app: the address at the other end of the connection, when somebody in between goes by what the
# request says about its sender.
PEER = 'but_why.peer'
BY_THE_SERVER = ('http.response.pathsend', 'http.response.zerocopysend')     # it reads the file itself: nobody sees what is in there
ENDS = ('http.response.body', *BY_THE_SERVER)


def starlette(module: ModuleType) -> None:
    _watch(module.Starlette, 'Starlette')


def fastapi(module: ModuleType) -> None:
    """It has an `__init__` of its own, and its `__call__` notes every request elsewhere before it calls the one of Starlette."""
    _watch(module.FastAPI, 'FastAPI')


def _watch(app: type, name: str) -> None:
    app.__call__ = watch_asgi(app.__call__)
    init = app.__init__

    @passed_over
    @wraps(init)
    def created(self, *args, **more):
        __traceback_hide__ = True
        init(self, *args, **more)
        quietly(say_loaded, name)
        quietly(announce, 'http')
    app.__init__ = created


def uvicorn(module: ModuleType) -> None:
    """Around every app, this one puts into the scope whom the request names as its sender. The tool has to know who it really was."""
    call = module.ProxyHeadersMiddleware.__call__

    @wraps(call)
    async def seen(self, scope, receive, send):
        __traceback_hide__ = True
        quietly(_note_peer, scope)
        return await call(self, scope, receive, send)
    module.ProxyHeadersMiddleware.__call__ = seen


def _note_peer(scope: dict) -> None:
    """Only the first one sees the connection: each further in has the word of the one before it. Inside of the app nobody needs it any more."""
    if scope.get('type') == 'http' and current() not in _open:
        scope.setdefault(PEER, _host_of(scope))


def uvicorn_server(module: ModuleType) -> None:
    """It does not end before its last connection has closed, and from Python 3.12 on not even when it has to stop at once. So no question of a page
    may wait any longer. It hears what it hears of a dead collector, without its thread: on Windows that one wakes only when the collector hangs up."""
    call = module.Server.shutdown

    @wraps(call)
    async def ending(self, *args, **more):
        __traceback_hide__ = True
        loop = asyncio.get_running_loop()
        _ending.append(loop)                                 # it can take requests for a while yet
        for answer in list(_questions):
            if answer.get_loop() is loop:                    # another thread may have a server that goes on
                _give_up(answer)
        try:
            return await call(self, *args, **more)
        finally:
            _ending.remove(loop)
    module.Server.shutdown = ending


def _give_up(answer: asyncio.Future) -> None:
    _tell(answer, quietly(lambda: _whole(own._gone(current_collector()))))


def watch_asgi(call: Callable) -> Callable:
    """Wraps the `__call__` of a class whose objects are apps. Of apps inside one another the outermost is watched."""
    # A server asks whether it is an `async def`.
    @wraps(call)
    async def watched(self, scope, receive, send):
        __traceback_hide__ = True
        visit = quietly(_visit_of, scope)
        if visit is None:
            return await call(self, scope, receive, send)
        if visit.is_own:
            return await _answer_own(visit, receive, send)
        answer = _Answer(visit, send)
        _open.add(visit.id)
        token = enter(visit.id)
        try:
            given = await call(self, scope, receive, answer.send)
            await answer.give_rest()
            return given
        except Exception:
            quietly(visit.closed, 500)
            await answer.give_rest()
            raise
        finally:
            leave(token)
            answer.end()
            quietly(finish, visit.id)                        # what a task behind the answer has asked for and not read to the end
    return watched


def _visit_of(scope: dict) -> Visit | None:
    # An answer that has ended counts for nothing: a server may begin the next request of a connection in the context of the one before.
    if scope.get('type') != 'http' or current() in _open:
        return None
    asyncio.get_running_loop()                               # in another kind of loop the tool cannot wait for its collector, and is turned off
    given = scope['headers'] = list(scope['headers'])
    headers = [(name.decode('latin-1').lower(), value.decode('latin-1')) for name, value in given]
    server = scope.get('server')
    visit = Visit(scope['method'], _path_of(scope), headers, _client_of(scope, headers), server[1] if server else None, scope.get('scheme') or 'http')
    if visit.hidden:
        scope['headers'] = [pair for pair, (name, _) in zip(given, headers) if name not in visit.hidden]
        if scope.get('extensions'):
            scope['extensions'] = {name: more for name, more in scope['extensions'].items() if name not in BY_THE_SERVER}
    return visit


def _path_of(scope: dict) -> str:
    """As the browser wrote it, without the query. A server may put the place where the app stands before it: that is not in the address of the tool."""
    raw = scope.get('raw_path')
    path = raw.decode('latin-1').partition('?')[0] if raw else quote(scope['path'], safe=AS_IT_IS, errors='replace')
    root = scope.get('root_path') or ''                      # uvicorn puts it before the path as it is, also with a blank in it
    inside = path.removeprefix(root if path.startswith(root) else quote(root, safe=AS_IT_IS, errors='replace'))
    return inside if is_own(inside) else path or '/'


def _client_of(scope: dict, headers: list[tuple[str, str]]) -> str:
    """Who is at the other end of the connection, '' when nobody knows. Without the connection itself, a request that names its sender may
    have written what stands in the scope."""
    peer = scope.pop(PEER, None)                             # the app does not see it
    if peer is not None:
        return peer
    return '' if any(name in SENDERS for name, _ in headers) else _host_of(scope)


def _host_of(scope: dict) -> str:
    client = scope.get('client')
    return str(client[0]) if client else ''


class _Answer:
    """
    What the app says about its answer, on the way to the server. Every step of the tool in here may fail, and the tool may be turned off at any moment.
    Then what has waited goes out as the app gave it. What has gone out already counts as said: nothing in here looks at it again.
    """

    def __init__(self, visit: Visit, send: Callable):
        self.visit, self._send = visit, send
        self.status: int | None = None                       # None: the app has given no head yet
        self._is_page = False                                # the script still has to find its place
        self._is_early = False                               # not even the head can go out yet
        # A head that waits for the first bytes of its page: they may say that no script goes in. Beside it the same one as the app gave it.
        self._head: dict | None = None
        self._given: dict | None = None
        self._held = b''                                     # the start of the page, as long as nothing of it has gone out

    async def send(self, message):
        __traceback_hide__ = True
        kind = message.get('type') if isinstance(message, dict) else None
        if kind == 'http.response.start' and self.status is None:
            return await self._begin(message)
        if kind != 'http.response.body':
            await self._let_head_go()
        if kind not in ENDS or self.status is None:
            return await self._send(message)
        is_last, part = not message.get('more_body'), message.get('body', b'')
        if kind == 'http.response.body' and self._is_page and isinstance(part, (bytes, bytearray, memoryview)):
            message = {**message, 'body': self._changed(part, is_last)}
            if self._is_early:
                return None
        if is_last:
            _open.discard(self.visit.id)                     # before the server hears of the end: it may begin the next request at once
        try:
            await self._let_head_go()
            return await self._send(message)
        except BaseException:
            self.end()                                       # the browser has gone. What the app makes of it is no answer any more
            raise
        finally:
            if is_last:
                self.end()

    async def _begin(self, message):
        __traceback_hide__ = True
        pairs = _pairs_of(message)
        head = None if pairs is None else quietly(self._look_at_head, message, pairs)
        if self._is_early:
            self._head, self._given, self.status = head, message, message['status']
            return None
        sent = await self._send(head or message)
        self.status = None if pairs is None else message['status']
        return sent

    def _look_at_head(self, message: dict, pairs: list[tuple[str, str]]) -> dict:
        head = _with(message, self.visit.head(message['status'], pairs))
        self._is_page, self._is_early = self.visit.tag is not None, self.visit.is_undecided
        return head

    def _changed(self, part, is_last: bool) -> bytes:
        """The piece as the browser gets it. Empty: it waits for the next one."""
        held = self._held + part
        piece = quietly(self._with_script, part, is_last)
        if piece is None:                                    # a mistake of the tool, here or anywhere else
            piece, self._is_page, self._is_early = held, False, False
            self._head = self._head and self._given
        self._held = b'' if piece else held
        return piece

    def _with_script(self, part, is_last: bool) -> bytes:
        visit = self.visit
        piece, instead = visit.body(part, is_last), visit.instead
        if self._head and instead is not None:
            self._head = _with(self._head, instead)
        self._is_page, self._is_early = visit.tag is not None and not is_last, visit.is_undecided and not is_last
        return piece

    async def _let_head_go(self) -> None:
        __traceback_hide__ = True
        head, self._head = self._head, None
        if head:
            await self._send(head)

    async def give_rest(self) -> None:
        """The app stops in the middle of its answer: the browser gets what it would have got by now."""
        rest = self._changed(b'', True) if self._is_page else b''
        try:
            await self._let_head_go()
            if rest:
                await self._send({'type': 'http.response.body', 'body': rest, 'more_body': True})
        except Exception:
            pass                                             # there is no browser any more

    def end(self) -> None:
        _open.discard(self.visit.id)
        quietly(self.visit.closed, self.status)


def _with(message: dict, headers: list[tuple[str, str]]) -> dict:
    return {**message, 'headers': [(name.encode('latin-1'), value.encode('latin-1')) for name, value in headers]}


def _pairs_of(message: dict) -> list[tuple[str, str]] | None:
    """The headers in this head. None: it is none by the rules of ASGI. The server gets it as it is and says so."""
    headers = message.get('headers', ())
    is_right = (isinstance(message.get('status'), int) and isinstance(headers, (list, tuple))
                and all(isinstance(one, (list, tuple)) and len(one) == 2 and isinstance(one[0], bytes) and isinstance(one[1], bytes) for one in headers))
    return [(name.decode('latin-1'), value.decode('latin-1')) for name, value in headers] if is_right else None


async def _answer_own(visit: Visit, receive: Callable, send: Callable) -> None:
    """What the page asks the tool. It waits for the collector no longer than somebody waits for the answer."""
    leash, answer, others = Leash(), asyncio.get_running_loop().create_future(), []
    is_told = True                                           # nobody waits for the collector

    async def first(other):
        """What comes first: this, or an answer. That one can come at any moment, from a server that stops."""
        others.append(asyncio.ensure_future(other))
        await asyncio.wait((answer, others[-1]), return_when=asyncio.FIRST_COMPLETED)
        return others[-1].result() if others[-1].done() else None

    def run(body):
        nonlocal is_told
        result = quietly(lambda: _whole(own.answer(visit, body, leash)))
        is_told = True
        _tell(answer, result)
    if quietly(_may_wait, visit):
        _questions.add(answer)
        if answer.get_loop() in _ending:
            _give_up(answer)
    try:
        body = await first(_question(receive)) if quietly(own.takes_body, visit) else b''
        if body is not None and not answer.done():
            is_told = False
            _in_a_thread(run, body)
            await first(_until_it_leaves(receive))
    except RuntimeError:
        _tell(answer, None)                                  # there is no room for one more thread, or Python ends
        await answer
    finally:                                                 # the server can call this off, too
        for other in others:
            other.cancel()
        _questions.discard(answer)
        if not is_told:
            try:
                _in_a_thread(quietly, leash.let_go)          # it can take a second, and the event loop has none
            except RuntimeError:
                pass                                         # Python ends, and the question with it
    if not answer.done():
        return                                               # the page has gone
    status, headers, content = answer.result() or (404, [], b'')
    await send(_with({'type': 'http.response.start', 'status': status}, headers))
    await send({'type': 'http.response.body', 'body': content, 'more_body': False})


def _may_wait(visit: Visit) -> bool:
    """Whether it takes the collector to answer this. The script and a refusal are ready at once, also while a server stops."""
    return is_api(visit.method, visit.path) and may_enter(visit.method, visit.path, visit.headers, visit.client)


def _in_a_thread(step: Callable, *args) -> None:
    """Not with `asyncio.to_thread`: its few threads are for the app, and Python does not end before they do."""
    Thread(target=step, args=args, name='but-why question', daemon=True).start()


def _tell(answer: asyncio.Future, result) -> None:
    """From any thread. The first result counts."""
    try:
        answer.get_loop().call_soon_threadsafe(lambda: answer.done() or answer.set_result(result))
    except RuntimeError:
        pass                                                 # the loop has ended meanwhile


def _whole(answer: own.Answer) -> tuple[int, list[tuple[str, str]], bytes]:
    status, headers, content = answer
    return status, headers, b''.join(content)


async def _until_it_leaves(receive: Callable) -> None:
    while (await receive())['type'] != 'http.disconnect':
        pass                                                 # the rest of a question that nobody reads


async def _question(receive: Callable) -> bytes | None:
    """No more than is needed to see that it is too long. None: not all of it came."""
    body = bytearray()
    while True:
        message = await receive()
        if message['type'] != 'http.request':
            return None
        if len(body) <= own.QUESTION:
            body += message.get('body', b'')
        if not message.get('more_body'):
            return bytes(body)
