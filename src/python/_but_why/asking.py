"""Runs the questions that the collector asks about a database of this process.

It knows no database. Whoever offers one hands over `connect`, which opens a connection of the tool's own, not a wrapped one of the app, that only reads
and has limits of its own, and `run`, which asks one question over such a connection and gives the rows. One thread has each connection from its opening
to its end, so a connection may be one that only its own thread may use. Only `stop` is called from another one.

A driver whose databases are files also tells when the app opens and closes one. Then we have it open for no longer than one question takes.
And it tells when the app needs one for itself for a moment. Then none of our questions reads it.

Python may let go of the app's objects anywhere, also inside of our own locked lines or while the app holds a lock of its own. So what runs there takes no lock
and waits for nobody: it calls `forgotten`. And while `_room` is held here nothing is done that needs another lock, as the start of a thread does.
"""
import os
import re
import sys
import time
from collections import deque
from collections.abc import Callable, Hashable, Iterable
from functools import wraps
from threading import Condition, Event, Lock, Thread, current_thread

from . import link
from .guard import is_on, quietly, when_off

CONNECT = 5.0           # a database far away needs about ten round trips
LIMIT = 2.0
KEEP = 0.5              # no connection is kept longer for a next question
STOP = 0.2              # how long who gave a question up waits for its connection to end
LEAVE = 1.0             # how long the app waits at most until our connection to its file is closed. It takes under 1 ms, unless other threads keep Python busy
PAUSE = 0.1             # how long nobody of ours opens a file that the app is about to delete or to move
PUT_OFF = 0.2           # after this time without an answer a question about a file gets a turn: the app waits for it,
TURN = 0.1              # but never longer than this,
NEXT = 1.0              # and if that was not enough, again after this
AGAIN = 0.01            # before a question is asked again that the app was in the way of
ANSWERS = 0.1           # of the time that a fork waits, what is kept for the link: its threads that answer end after ours
MOST = 3                # connections of our own at once in this process: an app's user is often allowed only a few
PATIENCE = 5            # attempts without an answer
TOGETHER = 7.0          # the waiting and both tries of a question end within this. The collector waits 7.5 s
DATABASES = 50          # that are kept
LONGEST = 2_000         # letters of the message of an error. A longer one is cut before the patterns look at it
SAFE = 2 ** 53          # JSON.parse rounds whole numbers beyond this


class NoAnswer(Exception):
    """A driver raises it from `connect` or `run` when its own limit has passed or the server did not answer. `TimeoutError` counts as the same. It is an
    attempt without an answer: after five of them nothing is tried any more until `try_again`, and it is never asked again at once."""


class Failed(Exception):
    """An answer that is an error. `code`: a text or None, in the codes that the collector knows: SQLSTATE, and for MySQL what `inPostgres` in
    mysql-reader.ts makes. `message`: goes out as it is, so it holds nothing that signs in."""

    def __init__(self, code: str | None, message: str):
        super().__init__(code, message)
        self.code, self.message = code, message


class Meanwhile(Failed):
    """The app has changed the file while the question read it, or had it for itself. It is asked again, as long as there is time."""


class _Source:
    """A database under its name."""

    def __init__(self):
        self.event = self.connect = self.run = self.stop = None
        self.line = None
        self.unanswered = 0
        self.is_left = False    # it is a file, and the app has been done with it
        self.moved = None       # when the app was last about to delete or to move it
        self.places = set()     # the names of the file, of its log and of the folders around it
        self.late = {}          # the questions without an answer, and when each gets a turn


class _Job:
    def __init__(self, sql, params, keep):
        self.sql, self.params, self.keep = sql, params, keep
        self.opened, self.done = Event(), Event()
        self.rows = self.error = None
        self.reused = False     # the connection had answered another question before
        self.silent = False     # there was no answer
        self.given_up = False
        self.cut = False        # a fork gave it up, or the app was done with the file or needed it for itself
        self.again = False      # it may be asked again then, or it did not even begin for such a reason


_sources: dict[str, _Source] = {}           # the one that was offered longest ago is first
_lines: set = set()             # whose thread is there
_users: dict[str, dict[int, bool]] = {}     # of each file that the app has open: its connections, and whether it is just closing that one
_alone: dict[str, set] = {}     # of each file: the calls of the app that need it for themselves right now
_forgotten: deque[tuple[str, int]] = deque()     # connections that the app has let go of without a close. Who holds `_room` next takes them out of `_users`
_resting = False                # from the step before a fork of the app until the one after it nobody of ours begins
_room = Condition()             # guards the other five, and what the threads of the lines share with those that ask


class _Line:
    """One connection and the thread that has it. A question that nobody waits for any more holds up only this thread."""

    def __init__(self, source):
        self.source = source
        self.jobs = 0           # that wait, or run right now
        self.running = None
        self.turn = None        # the question that is connected for, or runs
        self.keep = 0.0
        self.queue = deque()    # what waits for the thread, None: it ends. `_room` is told of each
        self.connection = None
        self.closing = Lock()    # `stop` never runs while the connection is closed, or after: its socket number may be the app's by then
        self.stopper = None
        self.has_begun = False
        self.gone = Event()     # its connection is closed, and it opens no other
        self.thread = Thread(target=self._work, name='but-why ask', daemon=True)

    def begin(self):
        """Called without `_room` held."""
        try:
            self.thread.start()
        except BaseException:                        # there are too many threads
            with _room:
                self.cut(again=True)
                _lines.discard(self)
                _room.notify_all()
            raise

    def end(self):
        """After the questions that wait. Called with `_room` held."""
        if self.source.line is self:
            self.source.line = None
        self.put(None)

    def cut(self, again=False):
        """Gives every open question up: who asked hears so at once. Called with `_room` held."""
        for job in (self.turn, *self.queue):
            if job is not None:
                job.cut, job.given_up, job.again = True, True, again
                job.opened.set()
                job.done.set()
        self.end()

    def put(self, job):
        """Called with `_room` held."""
        self.queue.append(job)
        _room.notify_all()

    def stop(self):
        """Has the driver end the question that hangs, in a thread of its own: nobody can tell how long that takes."""
        connection, stop = self.connection, self.source.stop
        if connection is None or stop is None:
            return False

        def end_it():
            with self.closing:
                if self.connection is connection:
                    try:
                        stop(connection)
                    except Exception:
                        pass                         # its own limit has to end the question then

        self.stopper = Thread(target=end_it, name='but-why ask', daemon=True)
        self.stopper.start()
        return True

    def interrupt(self):
        """What `stop` of a file does is done at once, so it needs no thread."""
        if self.closing.acquire(blocking=False):     # else the connection is just being closed
            try:
                if self.connection is not None and self.source.stop is not None:
                    self.source.stop(self.connection)
            except Exception:
                pass
            finally:
                self.closing.release()

    def _work(self):
        self.has_begun = True
        try:
            while True:
                with _room:
                    if not _room.wait_for(lambda: self.queue, self.keep or None):
                        if not self.jobs:
                            self.end()
                        continue
                    job = self.turn = self.queue.popleft()
                if job is None:
                    break
                skipped = job.given_up
                if not skipped:
                    self._answer(job)
                with _room:
                    self.running = self.turn = None
                    self.jobs -= 1
                    over = not self.jobs and (job.error is not None or not job.keep or job.given_up)
                    if over and self.source.line is self:
                        self.source.line = None
                # Who waits behind a question that was given up gets a new connection. On the one of a skipped question nothing has run.
                if over or job.error or (job.given_up and not skipped):
                    self._close()                    # before the answer goes out: nobody can delete an open file on Windows
                job.done.set()
                if over:
                    break
                self.keep = job.keep
        finally:
            self._close()
            self.gone.set()
            with _room:
                self.cut(again=True)                 # a question that came after the end
                _lines.discard(self)
                _room.notify_all()

    def _answer(self, job):
        try:
            if self.connection is None:
                connection = self.source.connect()
            else:
                connection, job.reused = self.connection, True
            with _room:
                self.connection, self.running = connection, job
                if job.given_up:                     # while it was opened
                    return
            job.opened.set()
            job.rows = [[_plain(value) for value in row] for row in self.source.run(connection, job.sql, job.params)]
        except (NoAnswer, TimeoutError):
            job.silent, job.error = True, _late()
        except BaseException as error:              # nothing may end this thread while somebody waits for it
            job.error, job.again = _failure(error, self.connection is not None), isinstance(error, Meanwhile)
        job.opened.set()

    def _close(self):
        with self.closing:
            connection, self.connection = self.connection, None
            if connection is not None:
                try:
                    connection.close()
                except Exception:
                    pass                             # it is gone then


def _not_at_the_end(step):
    """For what the app's own threads call. At the very end of Python one of ours can have been stopped while it held `_room`, and nobody ever lets go of it."""
    is_ending = sys.is_finalizing

    @wraps(step)
    def first(*args, **kwargs):
        if not is_ending():
            return step(*args, **kwargs)
    return first


@_not_at_the_end
def offer(db: str, event: dict, connect: Callable[[], object], run: Callable[[object, str, list], list[list]], stop: Callable[[object], None] | None = None) -> None:
    """Says that this process uses the database and can run questions there. Again after every change of its tables, and when another file has its name.

    `connect() -> connection` and `run(connection, sql, params) -> rows` are called in a thread of the tool, never in one of the app. `run` ends its
    transaction before it returns or raises: the connection may be kept for 0.5 s. `connect` has a limit of its own of at most 4 s, `run` of at most
    2 s, where the driver can do that. `stop(connection)` is called from another thread when the tool gives a question up. It shuts the socket of the
    connection down, without closing it, and returns at once. It never asks the server. A driver that gives no socket has no `stop`; then the question
    keeps its place until the driver's own limit ends it. For a database that is a file, see `opened`, the app's own thread calls it.
    """
    if not is_on():
        return
    with _room:
        source = _sources.pop(db, None) or _Source()
        _sources[db] = source
        source.event, source.connect, source.run, source.stop = {**event, 't': 'database', 'db': db}, connect, run, stop
        file = event.get('file', '').lower()
        source.places = {*file.split(os.sep), f'{os.path.basename(file)}-wal', f'{os.path.basename(file)}-shm'}
        if source.line is not None and not source.unanswered:
            source.line.end()                        # it was opened with what we knew before
        _forget()
    link.listen(answer)
    link.send(source.event, f'database {db}')


def _forget():
    """Called with `_room` held. A database with an open question stays."""
    for db, source in list(_sources.items())[:-1]:
        if len(_sources) <= DATABASES:
            return
        if source.line is None or not source.line.jobs:
            if source.line is not None:
                source.line.end()
            del _sources[db]


@_not_at_the_end
def knows(name: str) -> bool:
    """Whether this database is still here: one that was forgotten has to be offered again."""
    with _room:
        return name in _sources


@_not_at_the_end
def try_again(db: str) -> None:
    """The app has got a new connection to this database, so the tool may get one too."""
    with _room:
        source = _sources.get(db)
    if source is None or source.unanswered < PATIENCE or not is_on():
        return
    with _room:
        source.unanswered = 0
        if source.line is not None and not source.line.jobs:     # one that hangs keeps its place, or this would be one more
            source.line.end()
    link.send(source.event, f'database {db}')


@_not_at_the_end
def opened(db: str, user: int) -> None:
    """The app has this file open, with a connection of this number. Only a driver whose databases are files says so, and then also the others below."""
    with _room:
        _users_of(db)                                # first: the number can be the one of a connection that is no more
        _users.setdefault(db, {})[user] = False
        _room.notify_all()


@_not_at_the_end
def closing(db: str, user: int, may_wait: bool = True) -> None:
    """The app is about to close this connection to a file with a write-ahead log. If it is its last one, nothing of ours has the file open when this returns,
    and nothing opens it until `closed`. So the app's own is the last of all: only that one writes the log into the file. `may_wait`: as for `alone`."""
    may_wait = may_wait and not _room._is_owned()
    with _room:
        users = _users_of(db)
        if users.get(user, True):
            return
        if may_wait and all(is_closing for other, is_closing in users.items() if other != user):
            _let_late_ones_go_first(db)
        users[user] = True
        if not all(users.values()):
            return
    _leave(db)


@_not_at_the_end
def closed(db: str, user: int) -> None:
    """The app has closed this connection, with or without `closing`. Who wants to delete the file then calls `moves`."""
    with _room:
        _users_of(db)
        _take_out(db, user)
        _room.notify_all()


def forgotten(db: str, user: int) -> None:
    """In the place of `closed`, for a `__del__`. A question that is just reading the file goes on."""
    _forgotten.append((db, user))


def _users_of(db):
    """Called with `_room` held."""
    while _forgotten:
        _take_out(*_forgotten.popleft())
    return _users.get(db, {})


def _take_out(db, user):
    users = _users.get(db, {})
    if users.pop(user, None) is not None and not users:
        del _users[db]
        _alone.pop(db, None)
        if db in _sources:
            _sources[db].is_left = True


@_not_at_the_end
def alone(db: str, call: Hashable, may_wait: bool = True) -> None:
    """The app is about to do with this file what fails, or has to wait, while somebody reads it. Nothing of ours does when this returns, nor begins to until
    `shared` comes with the same `call`. `may_wait`: the app holds no lock on the file, so a late question may get its turn first. Else others of the app
    could be waiting for that lock, and they would wait for our question too."""
    may_wait = may_wait and not _room._is_owned()
    with _room:
        if may_wait:
            _let_late_ones_go_first(db)
        _alone.setdefault(db, set()).add(call)
    _leave(db)


def _let_late_ones_go_first(db):
    """Called with `_room` held, which others get meanwhile. Else an app that writes or opens its file all the time would put a question off for ever."""
    source, now = _sources.get(db), time.monotonic()
    late = [job for job, due in source.late.items() if due <= now] if source and source.late else None
    if late and not _room.wait_for(lambda: source.late.keys().isdisjoint(late), TURN):
        source.late.update(dict.fromkeys(source.late, time.monotonic() + NEXT))


@_not_at_the_end
def shared(db: str, call: Hashable) -> None:
    with _room:
        calls = _alone.get(db, set())
        calls.discard(call)
        if not calls and _alone.pop(db, None) is not None:
            _room.notify_all()


@_not_at_the_end
def moves(names: Iterable[str | bytes]) -> None:
    """The app is about to delete or to move these. If one is a file that it has closed, or a folder around it, then nothing of ours has that open when this
    returns, and nothing opens it in the next moment. Only the names count: a file with the same name in another folder is only asked a little later."""
    texts = [name if isinstance(name, str) else name.decode('utf-8', 'replace') for name in names]
    ends = [os.path.basename(os.path.normpath(text)).lower() for text in texts]
    with _room:
        dbs = [db for db, source in _sources.items() if not source.places.isdisjoint(ends) and not _users_of(db) and source.is_left]
        for db in dbs:
            _sources[db].moved = time.monotonic()
    for db in dbs:
        _leave(db, all_of_them=True)


def _leave(db, all_of_them=False):
    """Gives up our questions about this file, and waits until it is closed: mostly less than 1 ms, and never longer than `LEAVE`. Else only those of a connection
    that others notice: one with `is_apart` takes no lock in the file and uses no log."""
    with _room:
        lines = [line for line in _lines if line.source.event['db'] == db and (all_of_them or not getattr(line.connection, 'is_apart', False))]
        for line in lines:
            line.cut(again=True)
    end = time.monotonic() + LEAVE
    for line in lines:
        line.interrupt()
    if _room._is_owned():                            # an end of an object of the app calls this inside of our own locked lines, and our threads need them too
        return
    for line in lines:
        if line.has_begun and line.thread is not current_thread():       # one that has not finds its question given up, and opens nothing
            line.gone.wait(max(0.0, end - time.monotonic()))


def _closed_for(source):
    """How many seconds nobody of ours may open this file. Called with `_room` held."""
    users = _users_of(source.event['db'])
    if source.event['db'] in _alone:
        return TOGETHER                                  # `shared` tells when
    if users:
        return TOGETHER if all(users.values()) else 0    # `closed` tells when
    return 0 if source.moved is None else max(0.0, source.moved + PAUSE - time.monotonic())


def answer(command: dict) -> dict | None:
    """The body of the answer, without the id. None: this process does not know the database."""
    db = command.get('db')
    if command.get('do') != 'ask' or not is_on():
        return None
    with _room:
        source = _sources.get(db)
        if source is None:
            return None
        _sources[db] = _sources.pop(db)              # one that is asked about is the last to be forgotten
        key = object()
        source.late[key] = time.monotonic() + PUT_OFF
    keep = min(command.get('keep', 0) / 1000, KEEP)
    end = time.monotonic() + TOGETHER
    try:
        job = _ask(source, command['sql'], command['params'], keep, end)
        if job.reused and not job.cut and _was_closed(job) and time.monotonic() < end:
            job = _ask(source, command['sql'], command['params'], keep, end)
        while job.again and time.monotonic() < end:
            time.sleep(AGAIN)
            job = _ask(source, command['sql'], command['params'], keep, end)
    finally:
        with _room:
            source.late.pop(key, None)
            _room.notify_all()
    if job.again:                                    # as if another program were writing all the time
        return {'error': {'code': 'SQLITE_BUSY', 'message': 'database is locked'}}
    return {'error': job.error} if job.error else {'rows': job.rows}


def _was_closed(job):
    """As `wasClosed` in reader.ts: only this is asked again at once."""
    if job.silent or job.error is None:
        return False
    code = job.error['code']
    return not code or code.startswith(('08', '57P'))


def _ask(source, sql, params, keep, end):
    job = _Job(sql, params, keep)
    if source.unanswered >= PATIENCE:
        job.error = _late()
        return job
    with _room:
        line = source.line
        if line is None:
            line = _new_line(source, min(LIMIT, end - time.monotonic()))
        if line is None:
            job.error, job.again = _late(), not _resting and _closed_for(source) > 0     # nobody was asked, so it is no attempt
            return job
        is_new = not line.jobs and not line.has_begun
        if source.is_left or _users_of(source.event['db']):
            job.keep = 0                             # it is a file, and nobody may notice that we have it open
        line.jobs += 1
        line.put(job)
    if is_new:
        line.begin()
    for step, limit in ((job.opened, CONNECT), (job.done, LIMIT)):
        limit = max(0.0, min(limit, end - time.monotonic()))
        if not step.wait(limit):
            if _give_up(line, job):
                source.unanswered += 1
            given = _Job(sql, params, keep)          # the thread of the line may still write into the other one
            given.error = _late()
            return given
    if job.cut:                                      # it says nothing about the database, and its line may still write into it
        given = _Job(sql, params, keep)
        given.error, given.cut, given.again = _late(), True, job.again
        return given
    source.unanswered = source.unanswered + 1 if job.silent else 0
    return job


def _give_up(line, job):
    """Whether it was the turn of the question. One that only waited for its turn was never asked, and is no attempt."""
    with _room:
        job.given_up = True
        asked = line.turn is job
        hangs = line.running is job
    if hangs and line.stop():
        line.thread.join(STOP)
    return asked


def _new_line(source, limit):
    """Called with `_room` held. None: every place is taken by a connection that has not ended."""
    def is_free():
        if source.line is not None or _resting:
            return True                              # somebody else has opened it while we waited, or nobody may now
        if _closed_for(source):
            return False
        for other in _lines:
            if len(_lines) >= MOST and not other.jobs:
                other.end()                          # one that is only kept gives up its place
        # A database has one connection, also while an older one of it is still ending.
        return len(_lines) < MOST and all(other.source is not source for other in _lines)

    end = time.monotonic() + limit
    while not is_free():
        left = end - time.monotonic()
        if left <= 0:
            return None
        _room.wait(min(left, _closed_for(source) or left))
    if source.line is None and not _resting:
        source.line = _Line(source)                  # who asks has it begin
        _lines.add(source.line)
    return source.line


def _late():
    """Of a question without an answer, as Node's collector writes it: the terminal line makes its reason from this word."""
    return {'code': None, 'message': 'timeout'}


# A second net for what `run` raises: a driver or a server may repeat what it was given. Too much taken out is better than too little.
_QUOTED = r"""'(?:\\.|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)"""         # also one that was cut before its end
_SIGNS_IN = [(re.compile(pattern, re.IGNORECASE), by) for pattern, by in (
    (r'[a-z][a-z0-9+.-]{0,30}://\S+', '…'),
    (r'[^\s:/@\'"]+:\S*@\S+', '…'),                      # user:password@host, without a scheme
    (r'\b(bearer\s+)\S+', r'\1…'),
    (rf'((?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|identified\s+by)(?:["\']?\s*(?:=>|[:=])\s*(?=\S)|\s+(?=["\'])))(?:{_QUOTED}|\S+)', r'\1…'),
)]


def _failure(error, connected):
    """The code and the message of the database. Never with a connection string or a password."""
    try:
        if isinstance(error, Failed):
            return {'code': error.code, 'message': error.message}
        code = None
        for name in ('sqlite_errorname', 'sqlstate', 'pgcode', 'code'):
            code = getattr(error, name, None)
            if isinstance(code, str):
                break
            code = None
        if not connected:                            # such a message can repeat what it was given, in any form
            return {'code': code, 'message': f'Could not connect: {type(error).__name__}'}
        message = str(error)
        if len(message) > LONGEST:
            head = message[:LONGEST]
            message = head[:max(head.rfind(' '), head.rfind('\n'), 0)] + ' …'      # half a word could be half of what signs in
        for pattern, by in _SIGNS_IN:
            message = pattern.sub(by, message)
        return {'code': code, 'message': message}
    except BaseException:                            # an error of the app's libraries can raise when it is looked at
        return {'code': None, 'message': type(error).__name__}


def _plain(value):
    """A value of a row as `Stored` in src/shared/protocol.ts takes it. A text is never cut."""
    if value is None or type(value) in (str, bool):
        return value
    if isinstance(value, int):
        number = int.__int__(value)
        return number if -SAFE <= number <= SAFE else int.__repr__(number)
    if isinstance(value, float):
        number = float.__float__(value)
        if number != number:
            return 'NaN'
        if number in (float('inf'), float('-inf')):
            return 'Infinity' if number > 0 else '-Infinity'
        return number
    if isinstance(value, str):
        return str.__str__(value)
    # Not imported here: a driver that gives one has loaded it, and the app may have a file of that name.
    decimal = getattr(sys.modules.get('decimal'), 'Decimal', None)
    if decimal is not None and isinstance(value, decimal):
        return decimal.__str__(value)
    return {'omitted': True}                         # bytes, and what only the driver knows how to write


def _end_idle():
    """Python warns of a fork with threads, and a child must not speak over a connection of its parent. Every open question is given up: who
    asked hears so at once, also while the connection is still being opened, which nobody can end. All of it takes `KEEP` at most."""
    global _resting
    end = time.monotonic() + KEEP
    with _room:
        _resting = True
        _room.notify_all()                           # also those that only wait for their turn
        lines = list(_lines)
        busy = [line for line in lines if line.jobs]
        for line in lines:
            line.cut()
    for line in busy:
        line.stop()
    for line in lines:
        if line.gone.wait(max(0.0, end - ANSWERS - time.monotonic())):          # it may be about to begin
            line.thread.join(max(0.0, end - ANSWERS - time.monotonic()))
        if line.stopper is not None:
            line.stopper.join(max(0.0, end - ANSWERS - time.monotonic()))
    link.join_answers(max(0.0, end - time.monotonic()))     # the link ran its step first: its threads that answer can only end now


def _after_fork():
    global _resting
    _resting = False


def _in_child():
    global _room
    _room = Condition()
    _after_fork()
    _lines.clear()
    _alone.clear()
    for source in _sources.values():
        source.line, source.unanswered, source.late = None, 0, {}


def _let_go(reason):
    with _room:
        for line in _lines:
            line.end()
        _sources.clear()


when_off(_let_go)
if hasattr(os, 'register_at_fork'):
    os.register_at_fork(before=lambda: quietly(_end_idle), after_in_parent=_after_fork, after_in_child=_in_child)
