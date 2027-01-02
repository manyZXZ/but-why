"""What a page asks the tool, under `/__but-why/`. The app never hears of it. As `answerOwn` and `relay` in src/preload/http.ts."""
import json
import os
from collections.abc import Iterator

from . import policy
from .link import ask, current_collector, delivered, is_there, next_collector
from .page import Headers, Visit

# As in page.ts: by the time a page asks, the app may run without the tool.
MARK = b' \t \t\n'
SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'overlay.js')
QUESTION = 32_000_000                                        # bytes: the longest question of a page

Answer = tuple[int, Headers, Iterator[bytes]]


def _has_key(visit: Visit) -> bool:
    collector = current_collector()
    return collector is not None and policy.has_page_key(collector.token, visit.headers)


def takes_body(visit: Visit) -> bool:
    """Whether `answer` needs the body of this request. Nobody else gets to fill the memory with one. One byte more than QUESTION is enough."""
    return (policy.is_api(visit.method, visit.path) and policy.may_enter(visit.method, visit.path, visit.headers, visit.client)
            and _has_key(visit))


def answer(visit: Visit, body: bytes, leash=None) -> Answer | None:
    """Status, headers and content. None: the path is not the tool's. It may wait for the collector, so never call it in an event loop.
    `leash`: one of link.py, with which somebody else can end that wait."""
    if not visit.is_own:
        return None
    if not policy.may_enter(visit.method, visit.path, visit.headers, visit.client):
        return _whole(403, MARK, 'text/plain')
    if visit.path == f'{policy.OWN}overlay.js':
        with open(SCRIPT, 'rb') as script:
            return _whole(200, script.read(), 'text/javascript; charset=utf-8')
    if policy.is_api(visit.method, visit.path):
        return _relay(visit, body, leash) if _has_key(visit) else _refuse()
    return _whole(404, MARK, 'text/plain')


def _whole(status: int, content: bytes, kind: str) -> Answer:
    return status, [('content-type', kind), ('cache-control', 'no-store'), ('content-length', str(len(content)))], iter((content,))


def _say_why(error: str, **more) -> Answer:
    """With status 200, as every error the collector tells: the browser writes any other into the app's console."""
    return _whole(200, MARK + json.dumps({'error': error, **more}).encode(), 'application/json')


def _gone(collector) -> Answer:
    """What the page hears of a dead collector, also when another program has its port."""
    return _say_why(f'Error: connect ECONNREFUSED 127.0.0.1:{collector.port}' if collector else 'Error: connect ECONNREFUSED', why='gone')


def _refuse() -> Answer:
    """The answer to everybody without the key. It says where a browser on this machine gets it: from any other nobody can reach that port."""
    collector = current_collector()
    there = collector and (collector if is_there(collector) else next_collector(collector))
    return _say_why('No key', why='key', port=there.port) if there else _gone(collector)


def _relay(visit: Visit, body: bytes, leash) -> Answer:
    """Hands a question of the page on to the collector, with the key that the page never sees. Another program that has its port gets neither."""
    if len(body) > QUESTION:
        return _say_why('The question is too long')
    collector = current_collector()
    is_late = not delivered()                                # the page asks about an answer it has just got: what led to it comes first
    found = ask(f'/{visit.path[len(policy.OWN):]}', body, {}, is_late, **({} if leash is None else {'leash': leash}))
    if not found:
        return _gone(collector)
    status, kind, content = found
    return status, [('content-type', kind), ('cache-control', 'no-store')], _marked(content)


def _marked(content: Iterator[bytes]) -> Iterator[bytes]:
    yield MARK
    yield from content
