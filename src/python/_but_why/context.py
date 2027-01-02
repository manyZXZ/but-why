import os
import time
from _thread import RLock
from contextvars import ContextVar, Token
from sys import is_finalizing

# The framework's own threads and every asyncio task get a copy of both, a thread that the app starts by itself does not.
_request: ContextVar[str | None] = ContextVar('but_why_request', default=None)
# The place in the code that an async call carries into the thread that runs the query.
carried: ContextVar[tuple | None] = ContextVar('but_why_carried', default=None)


def current() -> str | None:
    """The request that is running now. None: in no request."""
    return _request.get()


def enter(request_id: str | None) -> Token:
    """What runs after this belongs to the request, until `leave` gets the token in a `finally`."""
    return _request.set(request_id)


def leave(token: Token) -> None:
    try:
        _request.reset(token)
    except (ValueError, RuntimeError):
        pass                                                 # a server may end an answer in another context than it began in, where nothing was entered


_last = 0.0
_lock = RLock()                                              # a signal handler of the app may ask while the same thread is in here


def tick() -> float:
    """The time in milliseconds. Every answer in this process is greater than the one before."""
    global _last
    now = time.time() * 1000
    if is_finalizing():                                      # only this thread goes on, and one that was stopped may have the lock for ever
        _last = now if now > _last else _last + 0.001
        return _last
    with _lock:
        _last = now if now > _last else _last + 0.001
        return _last


def _new_lock() -> None:
    global _lock
    _lock = RLock()


if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_new_lock)            # another thread may have held it, and that one is not in the child


def _uuid() -> str:
    """As `uuid.uuid4`, without loading what that module needs."""
    digits = os.urandom(16).hex()
    return '-'.join((digits[:8], digits[8:12], f'4{digits[13:16]}', f'{int(digits[16], 16) & 3 | 8:x}{digits[17:20]}', digits[20:]))


def _mark_of(run: str) -> str:
    """As `markOf` in rules.ts."""
    return run[:8]


_mark = _mark_of(os.environ.get('BUT_WHY_RUN', ''))


def mark() -> str:
    """How the request ids of this process begin."""
    return _mark


def renew_mark() -> None:
    """For a new collector, which cannot know the requests that the one before it has seen."""
    global _mark
    _mark = _mark_of(_uuid())


def new_id() -> str:
    """The id of a request. It begins with the mark of the run."""
    return _mark + _uuid()[len(_mark):]
