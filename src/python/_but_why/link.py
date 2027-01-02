import _signal                                               # not `signal`: the app may have a file of that name
import atexit
import json
import os
import re
import stat
import sys
import threading
import time
from _thread import allocate_lock, start_new_thread
from collections import deque, namedtuple
from collections.abc import Callable, Iterator
from functools import partial
from socket import AF_INET, IPPROTO_TCP, SOCK_STREAM, TCP_NODELAY, socket      # now: an app may put something else in its place later

from .context import _uuid, mark, renew_mark
from .guard import is_on, load, quietly, reason_of, turn_off, when_off
from .hooks import when_loaded
from .waiting import Item, Kept, Waiting, kept, to_json

try:
    from socket import MSG_NOSIGNAL                          # an app may have set SIGPIPE back, and a write after a hang-up would end it
except ImportError:
    MSG_NOSIGNAL = 0                                         # Windows has no such signal

Target = namedtuple('Target', 'port token')
# What goes out in one request. Without an answer the collector may have it all the same: it goes again as it was, under its number.
_Batch = namedtuple('_Batch', 'no token items body')

_PAUSE = 0.5                                                 # s between two looks for a collector
_GONE = 10                                                   # s without a collector, until nothing is kept for one
_FAREWELL = 0.5                                              # s a process that ends may stay for the last events, and a fork may wait
_LAST = 2 ** 17                                              # bytes: more than that must not wait then, or the writes behind the last reads come too late
_HASTE = 0.5                                                 # s a question of the page may wait for the events before it
_DOUBTS = 3                                                  # answers in a row that only a web server gave, until its port counts as taken
_KNOCK = 1                                                   # s: Windows knocks that long at a port of this computer where nobody is
_SILENCE = 10                                                # s until a collector that says nothing counts as gone
_CROWD = 10_000                                              # events that nobody has sorted in: only a thread that was stopped at the wrong moment leaves so many
_PATIENCE = 20                                               # the same for a question of the page. The collector itself waits up to 14.5: 2 for events on their way,
#                                                              5 for a first catalog and 7.5 for the value now (ARRIVAL, FIRST and ANSWER in src/collector)

_RUN, _ROOT, _FILE = (os.environ.get(f'BUT_WHY_{name}', '') for name in ('RUN', 'ROOT', 'FILE'))
# As `encodeURIComponent` does it. Not with `urllib.parse`: the app may have a file of that name, and nobody has looked for one yet.
_ROOT = re.sub(rb"[^\w.~!*'()-]", lambda sign: b'%%%02X' % ord(sign[0]), _ROOT.encode(errors='replace')).decode('ascii')


def _target_of(url: object, token: object) -> Target | None:
    """Only an address on this computer: what the app reads from its database never leaves it."""
    address = re.fullmatch(r'http://127\.0\.0\.1:(\d{1,5})/?', url, re.A) if isinstance(url, str) else None
    return Target(int(address[1]), token) if address and int(address[1]) < 2 ** 16 and isinstance(token, str) else None


_target = _target_of(os.environ.get('BUT_WHY_URL'), os.environ.get('BUT_WHY_TOKEN'))
_finding = allocate_lock()
_CONTROL = re.compile(r'[\x00-\x1f\x7f]')
_replaced = ''                                               # the token of one whose port another program has now
_doubts = 0
_in_the_way: str | None = None                               # the file of the app in the place of what reads an answer. None: nobody has looked yet


def _can_read() -> bool:
    """Loads what reads an answer. If a file of the app is in the way there is no way to the command either, so this process says it itself: the command has
    put the line into the environment, as for a Python that is too old."""
    global _in_the_way
    if _in_the_way is None:
        _in_the_way = load('connection', 'hmac', 'http.client')
        if _in_the_way:
            text, err = os.environ.pop('BUT_WHY_OWN_FILE', ''), sys.__stderr__               # taken out, so that the processes this one starts do not say it again
            line = text.replace('{}', _CONTROL.sub('?', _in_the_way)) + os.linesep
            try:
                if text:                                     # past the buffer: what nobody can read would stay in there, and then Python ends with 120
                    getattr(err.buffer, 'raw', err.buffer).write(line.encode(err.encoding, 'backslashreplace'))
            except Exception:
                pass                                         # closed, or not there
            turn_off(f'file {_in_the_way}')
    return not _in_the_way


def _judge(to: Target, status: int) -> None:
    """What an answer to `/health` without the proof means: another program has the port, and it is not asked again. Except after 400 and
    408, which a web server sends by itself, as when this process stood at a breakpoint for a minute before it could ask."""
    global _doubts, _replaced
    _doubts += 1
    if status not in (400, 408) or _doubts >= _DOUBTS:
        _replaced = to.token


class Leash:
    """Holds one question of a page. `let_go` ends it, because its browser has left or the app ends: from any thread, at any time, also twice. Who waits for
    the answer then gets what a dead collector gives, at once, and nobody looks for another collector."""

    def __init__(self):
        self.is_loose = False
        self.line: _Line | None = None

    def let_go(self) -> None:
        self.is_loose = True                                 # first: a connection that is not open yet looks at this when it is
        line = self.line
        if line:
            line.hang_up()


class _Line:
    """A kept connection. Nothing of the app goes out on it before the collector has proven that it is there: another program may have its port.
    The requests are written here and not by `http.client`: what an app or its tools do to that one would see them, and print them. Its reader comes
    with the first connection: an app may have to change `ssl`, which comes with it, before anybody loads that."""

    def __init__(self, leash: Leash | None = None):
        self._leash = leash or Leash()
        self._closing = allocate_lock()                      # nobody hangs up while it is closed, or after: its number may be that of a socket of the app by then
        self._socket: socket | None = None
        self._answer = None                                  # the last one, which keeps the socket open too
        self._token = ''                                     # of the collector that has proven itself on it

    def post(self, to: Target, path: str, headers: dict[str, str], body: bytes) -> bool:
        """False: no collector took it. Any answer of the collector counts, the same batch would only fail again."""
        # The collector may have closed a kept connection a moment ago. Then a new one tells whether it is still there.
        answer = self._call(to, 'POST', path, headers, body) if self._socket and self._token == to.token else None
        answer = answer or self.ask(to, 'POST', path, headers, body)
        if answer:
            self.read(answer)
        return answer is not None

    def ask(self, to: Target, method: str, path: str, headers: dict[str, str], body: bytes | None = None, patience: float | None = _SILENCE):
        """The answer of the collector over a new connection, with its content still to be read. None: it is not there."""
        if not self.prove(to):
            return None
        self._socket.settimeout(patience)
        return self._call(to, method, path, headers, body)

    def prove(self, to: Target) -> bool:
        """Opens the connection and lets the collector prove itself. The token does not go out for that."""
        self.close()
        if to.token == _replaced or not _can_read():
            return False
        line = self._socket = socket(AF_INET, SOCK_STREAM)
        try:
            line.settimeout(_KNOCK)
            line.connect(('127.0.0.1', to.port))
            line.setsockopt(IPPROTO_TCP, TCP_NODELAY, 1)
        except OSError:
            self.close()
            return False
        line.settimeout(_SILENCE)
        if self._leash.is_loose:
            self.close()
            return False
        answer = self._call(to, 'GET', '/health', {})
        return answer is not None and self.read(answer) is not None and self._socket is not None

    def _call(self, to: Target, method: str, path: str, headers: dict[str, str], body: bytes | None = None):
        """The answer, if it comes from the collector. Every request brings a new question: nobody can have heard the answer before."""
        global _doubts
        from hmac import compare_digest, digest
        from http.client import HTTPException, HTTPResponse
        question = _uuid()
        every = {'host': f'127.0.0.1:{to.port}', **headers, 'x-but-why-question': question}
        if path != '/health':
            every['authorization'] = f'Bearer {to.token}'
        if body is not None:
            every['content-length'] = str(len(body))
        lines = [f'{method} {path} HTTP/1.1', *(f'{name}: {value}' for name, value in every.items())]
        if ' ' in path or any(map(_CONTROL.search, lines)):
            raise ValueError('not one line for each header')
        try:
            self._socket.sendall('\r\n'.join((*lines, '', '')).encode('latin-1') + (body or b''), MSG_NOSIGNAL)
            answer = self._answer = HTTPResponse(self._socket, method=method)
            answer.begin()
        except (OSError, HTTPException):
            self.close()
            return None
        proof = digest(to.token.encode(), question.encode(), 'sha256').hex()
        if compare_digest(answer.headers.get('x-but-why-proof', '').encode('utf-8', 'replace'), proof.encode()):
            self._token, _doubts = to.token, 0
            return answer
        if path == '/health' and not self._leash.is_loose:    # else it may be only half an answer
            _judge(to, answer.status)
        self.close()
        return None

    def read(self, answer) -> bytes | None:
        """All of it. None: the collector has gone in the middle."""
        from http.client import HTTPException
        try:
            content = answer.read()
        except (OSError, HTTPException):
            self.close()
            return None
        if answer.will_close:
            self.close()
        return content

    def hang_up(self) -> None:
        """From another thread: who waits for an answer on it stops waiting."""
        if not self._closing.acquire(False):
            return
        try:
            if self._socket:
                self._socket.shutdown(2)                     # both ways
        except OSError:
            pass                                             # not connected yet, or the other side was faster
        finally:
            self._closing.release()

    def close(self) -> None:
        with self._closing:
            line, answer, self._socket, self._answer, self._token = self._socket, self._answer, None, None, ''
            for one in (answer, line):
                if one:
                    one.close()


class _Bell:
    """Wakes one thread. Only a bare lock, because an event may come from a `__del__` or a signal handler while the same thread is in here."""

    def __init__(self):
        self._quiet = allocate_lock()
        self._quiet.acquire()

    def ring(self) -> None:
        try:
            if self._quiet.locked():
                self._quiet.release()
        except RuntimeError:
            pass                                             # another thread was faster

    def wait(self, limit: float = -1) -> None:
        self._quiet.acquire(timeout=limit)


class _Thread:
    """A thread of the system, with what is used of a `threading.Thread`. Where gevent or eventlet has changed that one, it runs inside of the app's own
    thread, and each wait of the tool would stop the whole app."""

    def __init__(self, work: Callable[[], None]):
        self.work, self.running = work, allocate_lock()

    def start(self) -> None:
        self.running.acquire()
        try:
            start_new_thread(self.run, ())
        except RuntimeError:
            self.running.release()
            raise

    def run(self) -> None:
        try:
            self.work()
        finally:
            self.running.release()

    def is_alive(self) -> bool:
        return self.running.locked()

    def join(self, limit: float) -> None:
        if self.running.acquire(timeout=limit):
            self.running.release()


class _Process:
    """What this process has to tell, and the threads that talk with the collector: one tells, one listens, and each question has one until it is answered.
    After a fork the child gets a process of its own."""

    def __init__(self, lasting: dict[str, Kept] | None = None):
        self.id = _uuid()
        self.arrived: deque[tuple[Item, str | None]] = deque()
        self.is_crowded = False                              # more of them than it keeps
        self.lock = allocate_lock()                          # for the next two. The app never waits for it
        self.waiting = Waiting()
        self.lasting = lasting or {}                         # what a new collector needs before anything else
        self.greeted = ''                                    # the token of the collector that has it
        self.sent: _Batch | None = None                      # not answered yet
        self.count = 0                                       # the batches of this process
        self.lost = False                                    # the last `POST /events` reached no collector
        self.lost_at = 0.0
        self.is_resting = False                              # no thread begins: it is about to fork, or Python ends
        self.is_leaving = False                              # it ends
        self.leaves_at = 0.0                                 # when nobody waits for its last events any more
        self.starting = allocate_lock()
        self.threads: dict[Callable, threading.Thread | _Thread] = {}
        self.asked: list[threading.Thread | _Thread] = []              # each has a question to answer. Only `listen` changes it
        self.answering = allocate_lock()                     # for the next one, and for `answers`
        self.is_listening = False                            # the next answer needs the connection too
        self.news, self.pause, self.quiet = _Bell(), _Bell(), _Bell()
        self.events, self.commands, self.answers = _Line(), _Line(), _Line()       # an answer does not wait for the events

    def put(self, item: Item, key: str | None = None) -> None:
        """Nothing in here waits. Who finds the lock taken leaves the item to the one that has it, which may be the same thread further up."""
        if key is None and len(self.arrived) >= _CROWD:
            self.is_crowded = True
        else:
            self.arrived.append((item, key))
        while self.arrived and self.lock.acquire(False):
            try:
                self.sort_in()
            finally:
                self.lock.release()
        self.wake()

    def sort_in(self) -> None:
        while self.arrived:
            item, key = self.arrived.popleft()
            if key is not None:
                self.lasting[key] = item
            self.waiting.push(item)
        if self.is_crowded:
            self.is_crowded = False
            self.waiting.push(kept({'t': 'dropped', 'requestId': None}))

    def wake(self) -> None:
        if not self.is_resting:
            self.begin(self.deliver)
            if _answer and is_on() and not self.is_leaving:
                self.begin(self.listen)
        self.news.ring()

    def begin(self, work: Callable[[], None]) -> None:
        def runs() -> bool:
            return work in self.threads and self.threads[work].is_alive()

        if runs() or not self.starting.acquire(False):
            return
        try:
            if not runs():
                self.threads[work] = self.thread(work)
                self.threads[work].start()
        finally:
            self.starting.release()

    def thread(self, work: Callable[[], None]) -> threading.Thread | _Thread:
        # Asked here too: the last word goes out when the tool is off already, and a question may be the first that happens after gevent's change.
        return threading.Thread(target=self.run, args=(work,), name='but-why', daemon=True) if _can_talk() else _Thread(partial(self.run, work))

    def run(self, work: Callable[[], None]) -> None:
        try:
            if hasattr(_signal, 'pthread_sigmask'):
                _signal.pthread_sigmask(_signal.SIG_BLOCK, _signal.valid_signals())        # the app may wait for one in a thread of its own
            work()
        except Exception as error:
            turn_off(reason_of(error))
        finally:
            if work == self.deliver:
                self.events.close()
            elif work == self.listen:
                self.commands.close()
                with self.answering:
                    self.is_listening = False
                    self.answers.close()

    def headers(self, no: int | None = None) -> dict[str, str]:
        who = {'x-but-why-run': _RUN, 'x-but-why-root': _ROOT, 'x-but-why-process': self.id}
        return who if no is None else {**who, 'x-but-why-mark': mark(), 'x-but-why-batch': str(no), 'content-type': 'application/json'}

    def deliver(self) -> None:
        """One request at a time, so that a commit never overtakes its write."""
        while not self.is_resting:
            to = _target
            with self.lock:
                self.sort_in()
                if self.is_leaving:
                    self.waiting.drop_reads(_LAST)
                if self.sent is None or self.sent.token != to.token:
                    if self.sent:
                        self.waiting.put_back(self.sent.items)             # for a collector that is gone. The new one knows no numbers
                    if self.greeted != to.token:
                        self.waiting.greet(self.lasting.values())
                    self.sent = None
                    if len(self.waiting):
                        self.count += 1
                        self.sent = _Batch(self.count, to.token, *self.waiting.take())
            if self.sent is None:
                if self.is_leaving or not is_on():
                    return
                self.news.wait()
                continue
            no, token, items, body = self.sent
            if body is None or self.events.post(to, '/events', self.headers(no), body):
                if body is not None:
                    self.greeted, self.lost = token, False
                self.sent = None
                for item in items:
                    if not isinstance(item, Kept):
                        item()
                continue
            if self.is_resting:
                return                                       # it was the tool that hung up. The batch goes again when the app has forked
            if not self.lost:
                self.lost_at = time.monotonic()
            self.lost = True
            if time.monotonic() - self.lost_at > _GONE:
                with self.lock:
                    self.waiting.put_back(items)
                    self.waiting.clear()
                self.sent, self.greeted = None, ''           # should the same one come back, it needs all of `lasting` again
            if self.is_leaving or not is_on() and time.monotonic() - self.lost_at > _GONE:
                return                                       # until then the next collector is told why the tool is off
            self.pause.wait(_PAUSE)
            _find_collector()

    def listen(self) -> None:
        """One long answer with a command per line."""
        if not _can_read():                                  # before the loop: that takes a moment, and a short command may end meanwhile. Then it does not connect any more
            return
        from http.client import HTTPException
        while is_on() and not (self.is_resting or self.is_leaving):
            to = _target
            # The connection for the answers is opened first, so that one which ends before the first answer is noticed and opened again.
            with self.answering:
                self.is_listening = True
                is_there = self.answers.prove(to)
            answer = self.commands.ask(to, 'GET', '/commands', self.headers(), patience=None) if is_there else None
            if answer and not self.is_resting:               # who hangs up has said so before
                self.wake()                                  # a new collector knows nothing of this process yet
                try:
                    for line in answer:
                        if line.strip() and is_on():
                            # Not in here: one database that hangs would hold up the questions to all others.
                            thread = self.thread(partial(self.obey, to, line))
                            thread.start()
                            self.asked = [*(one for one in self.asked if one.is_alive()), thread]
                except (OSError, HTTPException):
                    pass
            if is_on() and not (self.is_resting or self.is_leaving):
                self.quiet.wait(_PAUSE)
                _find_collector()

    def obey(self, to: Target, line: bytes) -> None:
        command = json.loads(line)
        try:
            reply = _answer(command)
            body = None if reply is None else to_json({'id': command['id'], **reply})
        except Exception as error:
            # Not its message, which may hold what the app connects with.
            body = to_json({'id': command['id'], 'error': {'code': None, 'message': type(error).__name__}})
        if body is not None:
            with self.answering:
                self.answers.post(to, '/answers', self.headers(0), body.encode('ascii'))
                if not self.is_listening:
                    self.answers.close()

    def leave(self) -> None:
        """Waits until the last events are out, half a second at most, however often it is called."""
        self.is_leaving = True
        self.leaves_at = self.leaves_at or time.monotonic() + _FAREWELL
        try:
            if self.arrived or len(self.waiting) or self.sent:
                self.wake()                                  # after a fork nobody may be at work
            self.stop(self.leaves_at)
        except (Exception, KeyboardInterrupt):
            pass                                             # the app has ended, and a second Ctrl+C means this wait

    def stop(self, end: float) -> None:
        """Ends the thread that tells and the one that listens. When the process leaves, what waits goes out before."""
        for work in (self.listen, self.deliver):
            thread = self.threads.get(work)
            while thread and thread.is_alive() and time.monotonic() < end:
                self.commands.hang_up()
                self.answers.hang_up()
                if self.is_resting:
                    self.events.hang_up()
                for bell in (self.news, self.pause, self.quiet):
                    bell.ring()
                thread.join(0.02)


_process = _Process()
_former: _Process | None = None                              # the one before the tool was turned off: its threads may need a moment
_answer: Callable[[dict], dict | None] | None = None
_announced: set[str] = set()
_green: dict[str, Callable[[str], bool]] = {}                # whether gevent or eventlet has changed this module


def start() -> None:
    """Once, when the tool is loaded. `turn_off` ends it."""
    if hasattr(os, 'register_at_fork'):
        os.register_at_fork(before=_before_fork, after_in_parent=_after_fork, after_in_child=_in_child)
    when_loaded('multiprocessing.util', _watch_workers)
    when_loaded('gevent.monkey', lambda module: _green.update(gevent=module.is_module_patched))
    when_loaded('eventlet.patcher', lambda module: _green.update(eventlet=module.is_monkey_patched))


def send(event: dict, lasting: str | None = None) -> None:
    """Sends an event to the collector. A collector that cannot be reached is not an error. `lasting`: a new collector needs the newest
    event under this name before anything else."""
    if _can_talk():
        quietly(lambda: _process.put(kept(event, lasting is not None), lasting))


def _can_talk() -> bool:
    if not _target or not is_on():
        return False
    if _green and quietly(_is_green):
        _announced.add('gevent')                             # the command has one text for both
        turn_off('gevent')                                   # all threads of the app are one now: a wait of the tool would stop it
    return is_on()


def _is_green() -> bool:
    # A copy: another thread may load one just now.
    return any(is_changed(name) for is_changed in tuple(_green.values()) for name in ('socket', 'threading', 'thread'))


def announce(name: str, known: bool = True, **more) -> None:
    """Tells the command what this process uses, once for each name. `known` False: it cannot be watched. After `turn_off` with the same word
    it still goes out. `more`: what else there is to say of it, the first time."""
    if name not in _announced:
        _announced.add(name)
        send({'t': 'watching', 'name': name, 'known': known, **more}, f'watching {name}')


def delivered(limit: float = _HASTE) -> bool:
    """Whether everything that was sent so far has arrived. Waits for it, but not without a collector, and never longer than `limit`."""
    if not _can_talk() or _process.lost:
        return False
    arrived = threading.Event()
    quietly(_process.put, arrived.set)
    return arrived.wait(limit)


def listen(answer: Callable[[dict], dict | None]) -> None:
    """From now on the collector can ask this process. Each question comes in a thread of its own, several at once. None: another process knows."""
    global _answer
    if not _answer and _can_talk():
        _answer = answer
        quietly(_process.wake)


def join_answers(limit: float) -> None:
    """Waits until every question of the collector is answered, never longer than `limit`. For who runs the questions, in its own step before a fork, once it
    has ended them: nobody else can, so the link does not wait for them."""
    end = time.monotonic() + limit
    for one in filter(None, (_former, _process)):
        for thread in tuple(one.asked):
            thread.join(max(0, end - time.monotonic()))


def ask(path: str, body: bytes, headers: dict[str, str], late: bool, leash: Leash | None = None) -> tuple[int, str, Iterator[bytes]] | None:
    """What the collector says to a question of the page: status, content type and content. Asked over a new connection, on which it has just
    proven itself. `late`: something that was sent before the question is not there. None: there is no collector, or
    `leash` was let go."""
    if not _can_talk():
        return None
    leash = leash or Leash()
    to = None if leash.is_loose else _target
    answer = to and _ask_one(to, path, body, headers, late, leash)
    if to and not answer:
        to = next_collector(to, leash)
        answer = to and _ask_one(to, path, body, headers, True, leash)     # it has heard nothing of what came before
    return answer or None


def _ask_one(to: Target, path: str, body: bytes, headers: dict[str, str], late: bool, leash: Leash) -> tuple[int, str, Iterator[bytes]] | None:
    leash.line = line = _Line(leash)
    own = {'content-type': 'application/json', 'x-but-why-run': _RUN, **({'x-but-why-late': '1'} if late else {})}
    try:
        answer = line.ask(to, 'POST', path, {**own, **headers}, body, _PATIENCE)
        content = line.read(answer) if answer else None
        return None if content is None or leash.is_loose else (answer.status, answer.headers.get('content-type', 'application/json'), iter((content,)))
    finally:
        leash.line = None                                    # they point at each other
        line.close()


def current_collector() -> Target | None:
    """The collector this process reports to."""
    return _target


def is_there(to: Target) -> bool:
    """Whether this collector still answers. Another program may have its port by now."""
    if not _can_talk():
        return False
    line = _Line()
    try:
        return line.prove(to)
    finally:
        line.close()


def next_collector(gone: Target, leash: Leash | None = None) -> Target | None:
    """The one that takes the place of `gone`: when its terminal closes, the command in another terminal starts one within 2 seconds."""
    end = time.monotonic() + 2
    while _FILE and time.monotonic() < end and not (leash and leash.is_loose):
        _find_collector()
        if _target and _target.token != gone.token:
            return _target
        time.sleep(0.05)
    return None


def _find_collector() -> None:
    """Another terminal's command may have started a new collector and written its address into the file."""
    global _target
    if not _FILE:
        return
    with _finding:
        try:
            found = json.loads(_read_own_file(_FILE))
        except (OSError, ValueError):
            return                                           # not there, half written or of another user: the next look comes soon
        target = _target_of(found.get('url'), found.get('token')) if isinstance(found, dict) else None
        if target and target != _target:
            # The same command now reports to a new history. Requests of the old one are no longer on their way.
            if not _target or target.token != _target.token:
                renew_mark()
            _target = target


def _read_own_file(file: str) -> bytes:
    """As `readOwnFile` in own-file.ts: where all users share one temp folder, somebody else may have put it there to get this app's data."""
    opened = os.open(file, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0))
    with os.fdopen(opened, 'rb') as text:
        found, user = os.fstat(opened), getattr(os, 'getuid', None)
        if not stat.S_ISREG(found.st_mode) or (user and found.st_uid != user()):
            raise PermissionError(file)
        return text.read()


def _let_go(reason: str) -> None:
    """Nothing waits any more, and both threads end. Only the reason still goes out, if somebody is there who takes it."""
    global _former, _process
    _former = old = _process
    _process = _Process()
    old.arrived.clear()
    old.waiting, old.lasting = Waiting(), {}
    old.is_resting = True
    old.commands.hang_up()
    for bell in (old.news, old.pause, old.quiet):
        bell.ring()
    if _target and not old.is_leaving:
        name = reason if reason in _announced else f'switched off: {reason}'      # else no name that the command has a text for
        _process.put(kept({'t': 'watching', 'name': name, 'known': False}, lasting=True), 'off')


def _farewell() -> None:
    """A process that ends stays until the last events are out. After that no thread may begin: an event can still come from a `__del__`, and Python 3.11
    would wait for ever for a thread that cannot run any more."""
    try:
        _process.leave()
    finally:
        _process.is_resting = True


def _watch_workers(util) -> None:
    """A child of `multiprocessing` that begins with a fork ends without `atexit`. What its module runs at the end is set anew in each such child."""
    util.register_after_fork(_leave_worker, lambda leave: util.Finalize(None, leave, exitpriority=-1_000))


def _leave_worker() -> None:
    # Not the end yet, so a thread of the tool may still begin: Python 3.11 waits for the other threads of the child only after this step. What they send
    # then goes out if there is time for it. Nobody waits for it.
    _process.leave()


def _before_fork() -> None:
    """Python warns when a process with more than one thread forks, and the child would have their locks and not them. Who answers a question right now
    is for `join_answers`."""
    end = time.monotonic() + _FAREWELL
    for one in filter(None, (_former, _process)):
        one.is_resting = True
    for one in filter(None, (_former, _process)):
        try:
            one.stop(end)
        except Exception:
            pass                                             # also when the tool is off, so not `quietly`


def _after_fork() -> None:
    """Both threads begin again with the next event, or when somebody waits for the last one. Not here: Python may count the threads after this step."""
    _process.is_resting = False


def _in_child() -> None:
    """What waited is for the parent to send. The child is a process that the collector does not know yet."""
    global _finding, _former, _process
    _finding, _former = allocate_lock(), None
    _process = _Process({**_process.lasting, **{key: item for item, key in _process.arrived if key is not None}})


# Not in `start`: when another part of the tool cannot be loaded, that never runs, and the command still hears why.
when_off(_let_go)
atexit.register(_farewell)
