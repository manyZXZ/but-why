import re
from collections.abc import Callable, Iterable
from json import JSONEncoder

Step = Callable[[], object]                                  # called once everything before it has arrived

_MOST = 32 * 2 ** 20                                         # bytes, estimated
_READS = ('read', 'read')                                    # first they lose their rows, then they go
_BATCH, _BATCH_BYTES = 500, 2 ** 17
_AROUND = 300                                                # bytes of an event besides its texts

# The words of a query that may write. A read that has one of them in a name or a text only stays longer.
_WRITES = re.compile(r'\b(?:insert|update|delete|replace|load|merge|truncate|copy|call|do|execute|create|alter|drop)\b', re.I | re.A)

# ASCII only, so that the lone half of a sign goes out too. Python would write NaN, which is no JSON.
to_json = JSONEncoder(allow_nan=False, separators=(',', ':')).encode


class Kept:
    """An event as JSON in two parts. `short`: what a read gets in place of its rows, which are the second part.
    `kind`: what goes first when there is too much, in this order: read, query, request, dropped. Never: `never`, and `lasting`, which a new collector needs."""
    __slots__ = ('kind', 'request_id', 'start', 'end', 'short')

    def __init__(self, kind: str, request_id: str | None, start: str, end: str = '', short: str | None = None):
        self.kind, self.request_id, self.start, self.end, self.short = kind, request_id, start, end, short


Item = Kept | Step


def kept(event: dict, lasting: bool = False) -> Kept:
    """The event as it is now: the app may change its lists and objects later."""
    kind, request_id = event['t'], event.get('requestId')
    if lasting:
        return Kept('lasting', None, to_json(event))
    if kind in ('request', 'response', 'child', 'initiator'):
        return Kept('request', None, to_json(event))
    if kind == 'dropped':
        return Kept('never' if request_id is None else 'dropped', request_id, to_json(event))
    if kind != 'sql' or event['error'] or _WRITES.search(event['text']):
        return Kept('query', request_id, to_json(event))
    start = to_json({name: value for name, value in event.items() if name != 'rows'})[:-1]
    return Kept('read', request_id, start, f',"rows":{to_json(event["rows"])}}}', ',"rows":[],"truncated":true}')


def _weight(item: Item) -> int:
    return len(item.start) + len(item.end) + _AROUND if isinstance(item, Kept) and item.kind != 'lasting' else _AROUND


class Waiting:
    """What waits for the collector, in order. An app may read faster than the collector takes in, so there is a limit."""

    def __init__(self, most: int = _MOST):
        self._most = most
        self._items: list[Item] = []
        self._size = 0

    def __len__(self) -> int:
        return len(self._items)

    def push(self, item: Item) -> None:
        self._items.append(self._count(item))
        self._drop(self._most, (*_READS, 'query', 'request', 'dropped'))

    def take(self) -> tuple[list[Item], bytes | None]:
        """The oldest, as many as go out in one request, and the body of that. None: there are only steps."""
        parts: list[str] = []
        size = end = 0
        for item in self._items:
            if isinstance(item, Kept):
                if len(parts) == _BATCH or size >= _BATCH_BYTES:
                    break
                parts.append(item.start + item.end)
                size += len(parts[-1])
            end += 1
        items = self._items[:end]
        del self._items[:end]
        self._size -= sum(map(_weight, items))
        return items, f'[{",".join(parts)}]'.encode('ascii') if parts else None

    def put_back(self, items: list[Item]) -> None:
        """For another collector: the one that had them is gone."""
        self._items[:0] = map(self._count, items)
        self._drop(self._most, (*_READS, 'query', 'request', 'dropped'))

    def greet(self, items: Iterable[Kept]) -> None:
        """Puts these before all others. Those of their kind that still wait are older."""
        others = [item for item in self._items if not (isinstance(item, Kept) and item.kind == 'lasting')]
        self._items = [*items, *others]
        self._size = sum(map(_weight, self._items))

    def clear(self) -> None:
        """Nobody will come for it. Only that a write is missing is still told."""
        wrote = any(isinstance(item, Kept) and item.kind in ('query', 'never') for item in self._items)
        self._items, self._size = [], 0
        if wrote:
            self.push(kept({'t': 'dropped', 'requestId': None}))

    def drop_reads(self, most: int) -> None:
        """The oldest reads lose their rows, and those that have none left go, until no more than so many bytes wait."""
        self._drop(most, _READS)

    def _drop(self, most: int, kinds: tuple[str, ...]) -> None:
        """What is dropped is told in its place, once."""
        if self._size <= most:
            return
        goal = most * 0.9                                    # room for more than one event: looking at all takes time
        told = {item.request_id for item in self._items if isinstance(item, Kept) and item.kind in ('dropped', 'never')}
        for kind in kinds:
            if self._size <= goal:
                return
            left: list[Item] = []

            def tell(request_id: str | None) -> None:
                if request_id not in told:
                    told.add(request_id)
                    left.append(self._count(kept({'t': 'dropped', 'requestId': request_id})))

            for item in self._items:
                if self._size <= goal or not isinstance(item, Kept) or item.kind != kind:
                    left.append(item)
                    continue
                self._size -= _weight(item)
                if kind in ('request', 'dropped'):
                    continue
                request_id = item.request_id
                # Without its rows a read still tells that this line ran again.
                if item.short is not None and request_id is not None and len(item.end) > len(item.start):
                    left.append(self._count(Kept(kind, request_id, item.start, item.short)))
                if request_id is not None:
                    tell(request_id)
                if kind == 'query':
                    tell(None)
            self._items = left

    def _count(self, item: Item) -> Item:
        self._size += _weight(item)
        return item
