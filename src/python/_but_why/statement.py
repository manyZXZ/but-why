"""What a driver tells of a query, and the event that becomes of it. Nothing in here belongs to one driver or one database."""
import atexit
import os
import re
from collections.abc import Callable, Iterable, Iterator, Sequence
from weakref import ref

from .context import _uuid, current, tick
from .guard import quietly
from .link import send
from .sqltext import for_collector
from .values import MAX_TEXT, SAFE, packed

MAX_ROWS = 200
MAX_SETS = 200                                               # of one `executemany`


class Session:
    """A connection of the app. `tx`: its open transaction. `temporary`: the names of its own temporary tables, in small letters."""

    def __init__(self, db: str, dialect: str | None = None):
        self.db, self.dialect = db, dialect
        self.tx: str | None = None
        self.temporary: set[str] = set()


class Statement:
    """
    One query. To be made when the driver has answered: `session.tx` is then the transaction it ran in, and `params` are not yet changed by the app.
    A result with columns gets `fields`, then every row that the app reads. What nobody finishes ends by itself: when the app lets go of the cursor
    that holds this object, and at the latest with the request.
    """
    __slots__ = ('session', 'count', '_event', '_ran_at', '_at', '__weakref__')

    def __init__(self, session: Session, sql: str, params, place: tuple):
        self._event = None
        self.session, self.count = session, 0
        self._ran_at = self._at = tick()
        text, values, names = for_collector(sql, params, session.dialect)
        site, stack = place
        event = {'t': 'sql', 'requestId': current(), 'site': site, 'via': None, 'db': session.db, 'tx': session.tx, 'text': text,
                 'params': [packed(value) for value in values], 'packed': True, 'fields': [], 'rows': []}
        if session.dialect:
            event['dialect'] = session.dialect
        if stack:
            event['stack'] = stack
        if any(name is not None for name in names):
            event['names'] = [name or '' for name in names]
        if session.temporary:
            small = text.lower()
            if any(name in small for name in session.temporary):
                event['ownPath'] = True
        self._event = event

    def add(self, **more) -> None:
        """What only some databases tell of a query, in the names of SqlEvent. Before `done` and `failed`."""
        event = self._event
        if event is not None:
            event.update(more)

    def fields(self, names: list[str], sources: list | None) -> None:
        """The columns of the result. `sources`: for each what the driver knows of its place, as in a field of SqlEvent, or None. None for all: it is found in the text."""
        self._event['fields'] = [{'name': name, 'codeName': None, 'tableId': 0, 'columnId': 0, **(sources and sources[i] or {})} for i, name in enumerate(names)]
        if sources is None:
            self._event['unread'] = True
        _open[id(self)] = ref(self)

    def row(self, values: Sequence) -> None:
        event = self._event                                  # once: another thread may finish this at any moment
        if event is None:
            return
        self.count += 1
        self._at = tick()
        if self.count <= MAX_ROWS:
            # The short way for what `packed` would hand back as it is: nearly everything in a list of rows.
            event['rows'].append([value if value is None or (kind := type(value)) is str and len(value) <= MAX_TEXT and value.isascii()
                                  or kind is int and -SAFE <= value <= SAFE else packed(value) for value in values])

    def done(self, row_count: int | None, new_id: int | None = None) -> None:
        self._tell({'rowCount': row_count, 'error': None, **({} if new_id is None else {'newId': str(new_id)})})

    def failed(self, code: str | None, message: str) -> None:
        self._tell({'rows': [], 'rowCount': None, 'error': {'code': code, 'message': message}})

    def _tell(self, outcome):
        event, self._event = self._event, None
        if event is not None:
            _open.pop(id(self), None)
            if self.count:
                event['ranAt'] = self._ran_at
            send({**event, 'at': self._at, 'truncated': self.count > MAX_ROWS, **outcome})

    def __del__(self):
        if self._event is not None:
            quietly(self.done, None)


_open: dict[int, ref] = {}                                   # the statements whose rows the app may still read


def _still_open() -> list[Statement]:
    return [one for one in [its() for its in list(_open.values())] if one is not None and one._event is not None]


def finish(request_id: str | None) -> None:
    """The request is over: what it has not read to the end is told now. To be called before its `response` event."""
    for one in _still_open():
        event = one._event                                   # None: another thread was faster
        if event and event['requestId'] == request_id:
            one.done(None)


def _finish_all():
    for one in _still_open():
        one.done(None)


def _in_child():
    """What is open belongs to the process that was copied."""
    for one in _still_open():
        one._event = None
    _open.clear()


atexit.register(quietly, _finish_all)                        # `link` waits for the last events after this: it has registered itself before
if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_in_child)


def begun(session: Session) -> None:
    """A transaction is open, unless it was already."""
    session.tx = session.tx or _uuid()


_READS = re.compile(r'(?:\s|--[^\n]*\n|/\*(?:[^*]++|\*(?!/))*+\*/|\()*+(?:select|values|table|show|explain|(with))\b', re.I)
_WRITES = re.compile(r'\b(?:insert|update|delete|replace|merge)\b', re.I)


def _is_read(text):
    begins = _READS.match(text)
    return bool(begins) and not (begins[1] and _WRITES.search(text))


def ended(session: Session, state: str, savepoint: str | None = None) -> None:
    """`state`, as in a `tx` event: what has become of the open transaction, or of a part of it that `savepoint` names."""
    if not session.tx:
        return
    for one in _still_open():                                # the collector must have a write before it hears what became of it
        event = one._event
        if event and one.session is session and not _is_read(event['text']):
            one.done(None)
    send({'t': 'tx', 'tx': session.tx, 'state': state, 'savepoint': savepoint, 'at': tick()})
    if state in ('commit', 'rollback'):
        session.tx = None


_NOTHING = object()


class Sets:
    """
    The sets of parameters of an `executemany`, on their way from the app to the driver. Each is asked for once, and noted when the driver asks for the
    next one: it has run then, and the app has not changed it yet. `copy` gives what can be kept of one.
    """

    def __init__(self, given: Iterable, copy: Callable):
        self._given, self._copy = given, copy
        self._kept, self._count, self._running = [], 0, _NOTHING

    def __iter__(self) -> Iterator:
        __traceback_hide__ = True                            # as in wsgi.py: each step that an error can pass has it, and the error pages of Werkzeug and Django leave it out
        return self._each(iter(self._given))                 # what cannot be walked through fails here, as it does in the driver

    def _each(self, given):
        __traceback_hide__ = True
        for one in given:
            self._count += 1
            self._running = one
            yield one
            quietly(self._ran, one)

    def _ran(self, one):
        self._running = _NOTHING
        if len(self._kept) < MAX_SETS:
            self._kept.append(self._copy(one))

    def tell(self, session: Session, sql: str, place: tuple, failure: tuple[str | None, str] | None = None, total: int | None = None) -> None:
        """
        One event for each set that ran. `failure`: code and message, when it came to one. `total`: how many rows all sets have changed together, which is all
        that a driver knows. If there are as many, the collector can tell from the text and the keys of the table whether that was one row each.
        """
        is_even = failure is None and total == self._count
        for params in self._kept:
            one = Statement(session, sql, params, place)
            if is_even:
                one.add(even=True)
            one.done(None)
        if self._count - (self._running is not _NOTHING) > MAX_SETS:
            send({'t': 'dropped', 'requestId': None})
        if failure and (self._running is not _NOTHING or not self._count):       # else the app itself had no next set
            Statement(session, sql, None if self._running is _NOTHING else self._copy(self._running), place).failed(*failure)
