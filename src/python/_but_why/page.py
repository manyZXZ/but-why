"""A request of the app and the page that it brings, as `watch` in src/preload/http.ts. It knows no server: wsgi.py and asgi.py do."""
import re
from urllib.parse import unquote

from . import policy
from .context import new_id, tick
from .guard import quietly
from .link import announce, current_collector, send
from .statement import finish

ID = 'x-but-why-request'
EXPOSE = 'access-control-expose-headers'
MARK_LENGTH = 2                                              # bytes: so many tell whether a page is in UTF-16, which takes no script
START_LIMIT = 100_000                                        # a page that still has no first tag after this many bytes gets its script there
_COMMENT_END = re.compile(rb'--!?>')
NAMES = 5                                                    # that get a line in the terminal: a visitor can make up as many as they like

Headers = list[tuple[str, str]]

_named: set[str] = set()
_said_stopped = False


class Visit:
    """One request. It gets an id, the collector hears of it, and its answer gets the script if it turns out to be a page.

    `path` is as the browser wrote it, without the query. `client` is the address of the other side and `port` the one of this server, both as
    the server gives them: before anything of the app has changed them. '' and None: it does not say."""

    def __init__(self, method: str, path: str, headers: Headers, client: str, port: int | None, scheme: str):
        self.id = new_id()
        self.method, self.path, self.client, self.scheme = method, path, client, scheme
        self.headers = policy.headers_of(headers)
        self.hidden: frozenset[str] = frozenset()            # request headers that the app must not see
        self.tag: bytes | None = None                        # the script, until its place in the page is found. None: nothing to add (any more)
        self.instead: Headers | None = None                  # `body` has found a page that takes no script: these headers belong to it
        self.added = 0                                       # bytes: so much longer is the answer by its head than the app has said, for the script
        self._start = b''                                    # the start of the page, until then
        self._at = 0                                         # where in it the last search ended: everything before can stand in front of `<head>`
        self._has_html = False                               # `<html>` is a part of that
        self._untouched: Headers = []
        self._is_good = False                                # the answer is no error and leads to no other
        self._is_closed = False
        self.is_own = policy.is_own(path)                    # it asks the tool: the app and the collector never hear of it
        if self.is_own:
            return
        asset = {'asset': True} if policy.is_asset(self.headers) else {}
        send({'t': 'request', 'id': self.id, 'method': method, 'path': path, 'at': tick(), **asset})
        if policy.is_of_other_page(self.headers, port):
            announce('call')
        self._is_foreign = policy.is_foreign(self.headers) and not policy.is_own_form(self.headers)
        self._is_opened = policy.is_opened(method, self.headers)
        self._gets_script = policy.gets_script(method, self.headers, client)
        self._line = policy.line_for(self.headers, client, port) if self._is_opened and not policy.is_local(self.headers, client) else None
        if self._gets_script:                                # a page that the browser has kept would come back as "not modified", or as its missing part, without the script
            self.hidden = frozenset(('accept-encoding', 'if-none-match', 'if-modified-since', 'range', 'if-range'))

    def head(self, status: int, headers: Headers, has_length: bool = False) -> Headers:
        """The headers of the answer as the browser gets them. May be called again as long as nothing of the answer has gone out.

        Of a page they hold only if `body` does not say something else: see `is_undecided` and `instead`.
        `has_length`: if the app says how long its page is, they say how long it is with the script. Some servers keep a connection only then,
        and for each new one Django also connects to the database again. The name stays as the app writes it: a middleware may look for it."""
        self.tag = self.instead = None
        # Always the own id, also over one that a proxy has copied from the server behind it.
        given = [*_without(headers, ID), (ID, self.id)]
        if self._is_foreign:
            exposed = [value for name, value in headers if name.lower() == EXPOSE and value]
            given = [*_without(given, EXPOSE), (EXPOSE, ', '.join([*exposed, ID]))]
        tag = self._script(status, headers) if self._gets_script else None
        if tag:
            self._untouched = given
            length = _length_of(headers) if has_length else None
            self.added = len(tag) if length else 0           # an empty page gets no script
            given = [*_without(given, 'etag', 'last-modified', 'cache-control', *(['content-length'] if length is None else [])), ('cache-control', 'no-store')]
            given = [(name, str(length + self.added) if name.lower() == 'content-length' else value) for name, value in given]
        is_html = policy.is_html(headers)
        if self._line and (status == 304 or (status < 300 and is_html)):
            _say(*self._line)
        # An answer that leads on to another is no page yet. Of one that gets the script `body` says so, when it is in.
        self._is_good = status < 300
        if self._is_opened and (status == 304 or ((status < 300 or status >= 400) and is_html)) and not (tag and self._is_good):
            announce('other page', False)
        self.tag = tag
        return given

    @property
    def is_undecided(self) -> bool:
        """Whether the headers of `head` may still be the wrong ones. Until this is false nothing may go out, not even a head without content."""
        return self.tag is not None and len(self._start) < MARK_LENGTH

    def body(self, chunk: bytes, last: bool) -> bytes:
        """The next piece of the answer as the browser gets it. Empty: what was held back comes with a later piece, with the last one in any case.
        If `instead` is there after it, those headers take the place of the ones that `head` gave."""
        if self.tag is None:
            return chunk
        start = self._start + chunk
        if last and not start:
            return start                                     # for an empty answer the browser shows a page of its own
        is_early = len(start) < MARK_LENGTH and not last
        at = None if is_early else quietly(self._place_in, start, last or len(start) >= START_LIMIT, default=policy.NEVER)
        if at is None:
            self._start = start
            return b''
        tag, self.tag, self._start = self.tag, None, b''
        has_script = at != policy.NEVER
        if self._is_good:
            announce('page' if has_script else 'other page', has_script)
        if has_script:
            return start[:at] + tag + start[at:]
        self.instead = self._untouched
        return start

    def _place_in(self, start: bytes, complete: bool) -> int | str | None:
        """`policy.place_in`, which is asked only when it knows more than "too early": so a start in many small pieces is not read again with each."""
        if not complete and self._is_unfinished(start):
            return None
        return policy.place_in(start[:START_LIMIT], complete)

    def _is_unfinished(self, start: bytes) -> bool:
        at, known = self._at, len(self._start)
        if known - at > 5:                                   # a comment or a tag without its end: only the end can change that
            is_comment = start.startswith(b'<!--', at)
            if not (_COMMENT_END.search(start, max(at + 4, known - 3)) if is_comment else start.find(b'>', known) >= 0):
                return True
        at = policy._FILLER.match(start, at).end()
        html = None if self._has_html else policy._HTML.match(start, at)
        if html:
            self._has_html, at = True, policy._FILLER.match(start, html.end()).end()
        self._at = at
        return not policy._HEAD.match(start, at) and policy._UNFINISHED.fullmatch(start, at) is not None

    def closed(self, status: int | None) -> None:
        """The answer has ended, or its connection. None: it never began."""
        if not self._is_closed and not self.is_own:
            quietly(finish, self.id)                         # the results that the app has not read to the end: the collector wants them before the answer
            if status is not None:
                send({'t': 'response', 'id': self.id, 'status': status, 'at': tick()})
        self._is_closed = True

    def _script(self, status: int, headers: Headers) -> bytes | None:
        """What goes into the page. None: the answer is no page or only a part of one, or its policy stops the script."""
        if status == 206 or not policy.is_page(headers):
            return None
        rules = ','.join(value for name, value in headers if name.lower() == 'content-security-policy')
        origin = policy.origin_of(self.headers, self.scheme)
        nonce = policy.nonce_for(rules, origin)
        if nonce is None or not policy.may_ask(rules, origin):
            if status < 400:                                 # nobody looks for the tool on an error page
                _say_stopped(self.path)
            return None
        collector = current_collector()
        door = f' data-door="{collector.port}"' if collector and policy.may_reach(rules, f'http://127.0.0.1:{collector.port}') else ''
        end = f' nonce="{nonce}"' if nonce else ''
        return f'<script src="{policy.OWN}overlay.js" data-request="{self.id}" data-host="{self.headers["host"].lower()}"{door}{end}></script>'.encode('ascii')


def _without(headers: Headers, *names: str) -> Headers:
    return [(name, value) for name, value in headers if name.lower() not in names]


def _length_of(headers: Headers) -> int | None:
    """None: they say none, or nothing that one can add to."""
    found = [value for name, value in headers if name.lower() == 'content-length']
    return int(found[0]) if len(found) == 1 and re.fullmatch(r'\d{1,18}', found[0], re.A) else None


# The command writes the lines: these names are what it makes them of.

def _say_stopped(path: str) -> None:
    """Once in a process, as in Node."""
    global _said_stopped
    if not _said_stopped:
        _said_stopped = True
        announce(f'noScript {_without_tokens(path)}', False)


def _without_tokens(path: str) -> str:
    """A path can hold what opens a page, and others read a terminal too. Dots too many do no harm, so the rule is simpler than the one of the card."""
    return '/'.join('•••' if _may_be_token(unquote(part)) else part for part in path.split('/'))


def _may_be_token(part: str) -> bool:
    """One of letters alone is rare, and mostly has large and small ones."""
    return (len(part) >= 8 and any(one.isdigit() for one in part)) or (len(part) >= 16 and part.lower() != part != part.upper())


def _say(is_name: bool, name: str, own: str) -> None:
    """Why a page gets no script that was not opened at localhost, once for each name."""
    if name not in _named and len(_named) < NAMES:
        _named.add(name)
        announce(f'otherName {name} {own}' if is_name else f'otherAddress {name}', False)
