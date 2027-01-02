"""The line of the app's code behind a query, and the calls that led to it. What they look like stands in src/shared/protocol.ts."""
import _ast
import _warnings                                             # not `warnings`: while Python starts, the app's own file of that name could no longer be loaded
import os
import re
import sys
from _imp import source_hash                                 # not `hashlib`, for the same reason. What Python itself knows a source by
from contextvars import copy_context
from functools import partial
from itertools import islice
from opcode import opmap
from operator import call
from time import monotonic, time_ns
from types import CodeType, SimpleNamespace

from .context import carried                                 # what `place_now` gave where an async call began

STARTED = time_ns()                                          # a file that was saved clearly before this is the one that runs
# The times of a file come from a coarser clock than this one. It can be behind by one tick, 16 ms on Windows and less elsewhere, so a save right
# after the start looks like one before it. Nobody saves a file and has the app running 20 ms later: a reloader takes longer to start it again.
A_TICK = 20_000_000
MOST_CALLS = 3                                               # a helper, one on top of it, and the line that called that
MOST_SOURCE = 300_000                                        # bytes: reading this much can take a tenth of a second, and a person writes no more in one file
MOST_TEXT = 10_000                                           # characters of a query. What comes later is a list of values
MOST_VALUES = 1_000                                          # that one function holds or names. With more of them nobody looks for its texts
MOST_KEPT = 10_000                                           # places, and names of files. An app can make code without end
MOST_QUERIES = 500                                           # whose writer is remembered
MOST_SAVES = 4                                               # texts of one file: the first one, and the last ones after it
A_MOMENT = 0.05                                              # seconds. Asking Windows for the state of a file takes up to 25 µs


def _key(folder):
    return os.path.normcase(os.path.join(os.path.abspath(folder), ''))


def _is_in(path, *folders):
    return os.path.normcase(path).startswith(folders)


ROOT = os.path.realpath(os.environ.get('BUT_WHY_ROOT') or os.curdir)
IN_ROOT = _key(ROOT)
# The tool and the standard library. A call goes through them as if they were not there.
BETWEEN = (_key(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), _key(os.path.dirname(os.__file__)))
# The virtual environment. On some systems the folder of Python itself has the app in it.
ENVIRONMENTS = tuple(key for key in {_key(sys.prefix), _key(sys.exec_prefix), _key(sys.base_prefix)} if not IN_ROOT.startswith(key))
IN_PACKAGE = re.compile(r'[\\/](?:site|dist)-packages[\\/]')
# An event loop and a server begin each piece of work anew. What stands above them started the loop or the server, as the `uvicorn.run(app)` of the app:
# it did not lead to the query. The two files of the tool call the app for each request.
BEGINNINGS = {os.path.normcase(os.path.join(os.path.dirname(os.__file__), 'asyncio', name)) for name in ('events.py', 'runners.py')} \
    | {os.path.normcase(os.path.join(os.path.dirname(os.path.abspath(__file__)), name)) for name in ('asgi.py', 'wsgi.py')}
# So does a framework where it takes a request in: each of these files stands between the view, or the next middleware, and whatever handed the
# request on to it. A line of the app above it, as `response = get_response(request)` in a middleware, only handed the request on: it did not
# read or write. What the framework calls from there, a view, a signal or a middleware that asks the database itself, is nearer to the query.
# asgiref runs the work of an async server in the thread where a middleware that is no `async def` waits, with no file of Django between.
TAKES_IN = re.compile(r'[\\/](?:asgiref[\\/]current_thread_executor|django[\\/](?:core[\\/]handlers[\\/]exception|views[\\/]generic[\\/]base)|flask[\\/]app'
                      r'|(?:starlette|fastapi)[\\/]routing)\.py$', re.I)
# `passed_over` in wsgi.py gives the code of the tool such a name, for the sake of Python's warnings. In here it counts as the file that it comes from.
RENAMED = re.compile(r'<but_why/(\w+\.py), passed over like importlib\._bootstrap>')

# What a frame is, when it is no code of the app. Behind a library a call can be anything, the next step of a middleware for example.
# Or where a piece of work begins: the walk ends there.
PASSED, LIBRARY, BEGINNING = object(), object(), object()
files = {}                                                   # by the name in the code: a `File`, or one of these three
places = {}                                                  # by the code and where it is in there
writers = {}                                                 # by the query and the calls: which of them wrote it
known_texts = {}                                             # by the hash, so that no string of the app is kept: has it a table in it


def place_now(query: str | None) -> tuple[dict | None, list[dict] | None]:
    """The line that sends this query, and the calls that led to it, itself first. Both None: no code of the app, or nothing proves the line."""
    try:
        return _place(sys._getframe(1), query)
    except Exception:
        return None, None


def _place(frame, query):
    calls, near, is_behind, texts = [], 0, False, []
    while frame is not None and len(calls) < MOST_CALLS:
        code = frame.f_code
        file = files.get(code.co_filename) or _file_of(code.co_filename)
        if file is LIBRARY:
            if calls:
                is_behind = True
        elif file is BEGINNING:
            if code.co_name != 'update_template_context':    # Flask: `render_template` of the app called it, and a library fills in what every page shows
                break
            if calls:
                is_behind = True
        elif file is not PASSED:
            text, key = file.look(), (id(code), frame.f_lasti)
            place = places.get(key)
            if text and (place is None or place.now is not text):
                place = Place(file, text, code, frame.f_lasti, frame.f_globals)
                if len(places) >= MOST_KEPT:
                    places.clear()
                places[key] = place
            if not text or place.line is None:
                if not calls:
                    return None, None
                break                                        # the call around it did not call the one before it
            calls.append(place)
            if not is_behind:
                near += 1
                texts += [value for name in place.names if _has_table(value := dict.get(frame.f_globals, name))]
        frame = frame.f_back
    if not calls:
        return carried.get() or (None, None)
    writer, stack = _writer_of(calls, near, query, texts), []
    for i, place in enumerate(calls):
        if i < near or i == writer:
            stack.append({'file': place.file, 'line': place.line, 'block': place.block, 'spot': place.spot})
            if i == writer:
                stack[-1]['wrote'] = True
    return {'file': calls[0].file, 'line': calls[0].line}, stack


def _writer_of(calls, near, query, texts):
    """Which of these calls wrote the query, or -1: none of them, or nobody can tell. `texts`: what the names outside of a function hold right now."""
    if type(query) is not str or len(calls) < 2 or not (texts or any(place.has_texts for place in calls)):
        return -1
    key = (query[:MOST_TEXT], near, *texts, *calls)
    writer = writers.get(key)
    if writer is None:
        writer = _find_writer(calls, near, key[0], texts)
        if len(writers) >= MOST_QUERIES:
            writers.clear()
        writers[key] = writer
    return writer


def _find_writer(calls, near, query, texts):
    """
    The one whose code has the text that makes up most of the query. A call that only hands on what it was given wrote nothing, and a helper can have
    a text that fits just because it looks at the queries. Behind a library only the texts in the code itself count.
    """
    query = _evened(query)
    table = TABLE.search(query)
    if not table:
        return -1
    most, writer, is_alone, is_all_read, best = 0, -1, True, True, []
    for i, place in enumerate(calls):
        if place.own is None or place.is_unread:
            is_all_read = False                              # nobody looked at what it holds, or nobody can tell which call of the line it is
            continue
        if place.source is HANDED_ON:
            continue
        known = [place.own] if i >= near else [place.own, _texts_in(texts) if place.names else place.named]
        if None in known:
            return -1
        fit = _fit_in(query, table[0], known)
        length = _length_of(fit)
        if length > most:
            most, writer, is_alone, best = length, i, True, fit
        elif length == most and length and place.code is not calls[writer].code:
            is_alone = False
    if writer < 0:
        return -1
    # A text that is sent as it is makes up the whole query. Only where the call puts its text together with something else, the query can go on
    # after it. What the calls further in add to what they are given, `limit` for example, belongs to the query too. But when the text can be the
    # rows of a query that was sent before, or nobody can tell what the call sends, the calls further in can have a text of their own.
    place = calls[writer]
    adding = calls[writer:writer + 1] if place.is_result or place.source is UNKNOWN else calls[:writer + 1]
    if not place.builds and not _is_all_but_values(query, best, [part for each in adding for part in each.more]):
        return -1
    # A call around the one that wrote it can hold the same text, and so can one that nobody read. Then the text has to stand in the call itself.
    return writer if is_alone and is_all_read or place.source is IN_CALL else -1


def _fit_in(query, table, known):
    """Where the longest of these texts stands in the query, together with one that the query begins with. It has to name the main table. Empty: none fits."""
    fits = [_find_in(query, parts) for tables, _ in known for parts in tables.get(table, ())]
    whole = max((fit for fit in fits if fit and not fit[0][0]), key=_length_of, default=[])
    rest = max((fit for fit in fits if fit and fit[0][0]), key=_length_of, default=[])
    # An f-string stands in the code as its pieces.
    starts = [_find_in(query, parts) for _, starts in known for parts in starts] if rest else []
    start = max((fit for fit in starts if fit and not fit[0][0]), key=_length_of, default=[])
    return max(whole, start and start + rest, key=_length_of)


def _find_in(query, parts):
    """Where each of these parts begins and ends in the query, when all of them stand in there in this order."""
    at, fit = 0, []
    for part in parts:
        at = query.find(part, at)
        if at < 0:
            return []
        fit.append((at, at + len(part)))
        at += len(part)
    return fit


def _length_of(fit):
    return sum(end - begin for begin, end in fit)


def _is_all_but_values(query, fit, more=()):
    """Nothing but values is left of the query without these parts, and without those of `more`. Their quotes stay, because a value can stand between two of them."""
    left = list(query)
    for begin, end in fit:
        left[begin:end] = [sign if sign == "'" else ' ' for sign in query[begin:end]]
    left = ''.join(left)
    if not A_VALUE.sub('', left).strip():
        return True
    for part in more:
        at = left.find(part)
        while at >= 0:                                       # no pattern: each new text would make many, and Python keeps them for the app too
            end = at + len(part)
            if not any(sign.isalnum() or sign == '_' for sign in left[at - 1:at] + left[end:end + 1]):     # a whole word, not a piece of one
                left = left[:at] + ' ' * len(part) + left[end:]
            at = left.find(part, end)
    return bool(more) and not A_VALUE.sub('', left).strip()


def _file_of(name):
    if len(files) >= MOST_KEPT:
        files.clear()
    return files.setdefault(name, _read_name(name))


def _read_name(name):
    renamed = RENAMED.fullmatch(name)
    if renamed:
        name = os.path.join(os.path.dirname(os.path.abspath(__file__)), renamed[1])
    if not os.path.isabs(name):
        return PASSED                                        # code that was made while the app runs, or that is a part of Python
    path = os.path.abspath(name)
    if os.path.normcase(path) in BEGINNINGS:
        return BEGINNING
    if IN_PACKAGE.search(path):
        return BEGINNING if TAKES_IN.search(path) else LIBRARY
    if _is_in(path, *BETWEEN):
        return PASSED
    if not _is_in(path, IN_ROOT):
        path = os.path.realpath(path)
    # The code of a Jinja template has the name of the template, and lines of its own.
    if not _is_in(path, IN_ROOT) or _is_in(path, *ENVIRONMENTS) or IN_PACKAGE.search(path) or os.path.splitext(path)[1].lower() not in ('.py', '.pyw', ''):
        return BEGINNING if TAKES_IN.search(path) else LIBRARY
    return File(path)


class File:
    """A file of the app. `texts`: those that it had while the app ran, as far as somebody saw them. `now`: the one on the disk, None when it cannot be read."""
    __slots__ = ('path', 'name', 'texts', 'now', 'state', 'looked', 'traced')

    def __init__(self, path):
        self.path, self.name = path, os.path.relpath(path, ROOT).replace(os.sep, '/')
        self.texts, self.now, self.state, self.looked, self.traced = [], None, None, -1, {}

    def look(self):
        """The text of the file now."""
        at = monotonic()
        if self.looked < 0 or at - self.looked > A_MOMENT:
            if self.now:
                self.looked = at                             # nobody else has to wait for this
            self._read_again()
            self.looked = at
        return self.now

    def _read_again(self):
        try:
            state = _state_of(self.path)
        except OSError:
            return                                           # it was deleted, or an editor is about to put the new one there
        if state == self.state:
            return
        source = None
        try:
            for _ in range(2):
                source, before, state = _read(self.path), state, _state_of(self.path)
                if state == before:
                    break
                source = None                                # it was saved while it was read
        except OSError:
            pass
        if source is None:
            self.now = self.state = None
            return
        lines = _lines_of(source)                            # the ends of the lines are no part of the code
        for _ in range(2):
            texts = self.texts
            text = next((text for text in texts if text.lines == lines), None)
            if text:
                break
            text = Text(source, lines, not texts and max(state[:2]) <= STARTED - A_TICK)
            more = [*texts[:1], *texts[1:][2 - MOST_SAVES:], text]
            if self.texts is texts:                          # otherwise another thread has read it at the same time
                self.texts = more
                break
        self.now, self.state = text, state

    def trace(self, code, now):
        """A text with this code in it, the code there, and the same code in the text that is on the disk now. None: nothing proves where it is."""
        known = self.traced.get(id(code))
        if not known or known[1] is not now:
            if len(self.traced) >= MOST_KEPT:
                self.traced.clear()
            self.traced[id(code)] = known = (code, now, self._trace(code, now))
        return known[2]

    def _trace(self, code, now):
        if now.is_original and now.is_too_large:
            return now, code, code
        # Many lambdas are alike. When nobody saw the text that the app loaded, one of them can stand where another one was, in any text after it.
        is_named, texts = code.co_name[0] != '<' or code.co_name == '<module>', self.texts
        if not is_named and not texts[0].is_original:
            return None
        origin = next((text for text in texts if text.has(code)), None)
        if origin is now:
            return now, code, code
        if origin:
            here = origin.find(code) and now.find(code)
            return here and (origin, code, here)
        here = is_named and now.find(code)
        return here and (now, here, here)


def _state_of(path):
    state = os.stat(path)
    return state.st_mtime_ns, state.st_ctime_ns, state.st_size


def _read(path):
    with open(path, 'rb') as file:
        return file.read()


CODING = re.compile(rb'[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)')


def _lines_of(source):
    """In UTF-8: this is what Python counts the columns in."""
    lines = source.removeprefix(b'\xef\xbb\xbf').splitlines()
    try:
        name = next((found[1].decode() for found in map(CODING.match, lines[:2]) if found), 'utf-8')
        return lines if name.lower() in ('utf-8', 'utf8') else [line.decode(name).encode() for line in lines]
    except (LookupError, ValueError):
        return lines


FUNCTIONS = (_ast.FunctionDef, _ast.AsyncFunctionDef)
BLOCKS = ('body', 'orelse', 'finalbody', 'handlers', 'cases')    # where a statement has others in it


class Text:
    """
    A text of a file. `is_original`: it was there before the app started. `codes`: by their names, None when nobody can read the text.
    `functions`: the last line of each, by its first one. `made`: what `_made_in` found in the last one that somebody asked for, None when nobody can read it.
    """
    __slots__ = ('lines', 'is_original', 'is_too_large', 'statements', 'functions', 'made', 'codes')

    def __init__(self, source, lines, is_original):
        self.lines, self.is_original, self.is_too_large, self.statements, self.codes = lines, is_original, len(source) > MOST_SOURCE, [], None
        self.functions, self.made = {}, (None, {})
        if self.is_too_large:
            return
        try:
            tree = _compiled(source, _ast.PyCF_ONLY_AST)
            left, codes = [_compiled(tree)], {}
        except Exception:
            return                                           # somebody is in the middle of an edit
        numbers = {}
        for node in tree.body:
            above = getattr(node, 'decorator_list', None)
            place = (above[0].lineno, 0) if above else (node.lineno, node.col_offset)
            name = source_hash(0, self.part(*place, node.end_lineno, node.end_col_offset)).hex()[:8]
            number = numbers[name] = numbers.get(name, -1) + 1
            self.statements.append((place, (node.end_lineno, node.end_col_offset), f'{name}.{number}' if number else name))
        while left:
            code = left.pop()
            codes.setdefault(code.co_qualname, []).append(code)
            left += [value for value in code.co_consts if type(value) is CodeType]
        self.codes, left = codes, [*tree.body]
        while left:
            node = left.pop()
            if type(node) in FUNCTIONS:
                self.functions[(node.decorator_list or [node])[0].lineno] = node.end_lineno
            for block in BLOCKS:
                left += getattr(node, block, ())

    def part(self, line, column, end_line, end_column):
        lines = self.lines[line - 1:end_line]
        lines[-1] = lines[-1][:end_column]
        lines[0] = lines[0][column:]
        return b'\n'.join(lines)

    def statement_at(self, line, column):
        """
        The statement at the left edge around this place, a function or class mostly: where it begins and ends, and a name for its text.
        Without a column it is the first one in the line.
        """
        return next((each for each in self.statements if (each[0][0] <= line <= each[1][0] if column is None else each[0] <= (line, column) < each[1])), None)

    def expression_at(self, line, end_line, column, end_column):
        """What stands there, as a tree. None: it is no expression of its own."""
        try:
            return _compiled(b'(' + self.part(line, column, end_line, end_column) + b'\n)', _ast.PyCF_ONLY_AST).body[0].value
        except Exception:
            return None

    def made_in(self, code):
        """What the variables of this function get in it. None: nobody can read the function."""
        known = self.made
        if known[0] is not code:
            statements = self.function_of(code)
            self.made = known = (code, _made_in(statements, code) if statements else None)
        return known[1]

    def function_of(self, code):
        """The statements of the function with this code, as trees. Only the function is read, because the class around it can be most of the file."""
        line = code.co_firstlineno
        if code.co_name[0] == '<' or line not in self.functions:
            return []
        source = b'\n'.join(self.lines[line - 1:self.functions[line]])
        try:
            node = _compiled(b'if 1:\n' + source if source[:1].isspace() else source, _ast.PyCF_ONLY_AST).body[0]
        except Exception:
            return []
        return (node.body[0] if type(node) is _ast.If else node).body

    def has(self, code):
        """Whether this very code stands in here, in the same lines."""
        return any(each.co_firstlineno == code.co_firstlineno and each.co_linetable == code.co_linetable and _shape_of(each) == _shape_of(code)
                   for each in self._all(code))

    def find(self, code):
        """The same code, wherever it stands in here. None: it was changed, or nobody can tell which one it is."""
        shape = _shape_of(code)
        same = [each for each in self._all(code) if _shape_of(each) == shape]
        return same[0] if len(same) == 1 else None

    def _all(self, code):
        return (self.codes or {}).get(code.co_qualname, ())


NAME = '<but-why>'
OURS = ('ignore', None, Warning, re.compile(NAME), 0)


def _compiled(source, flags=0):
    """
    Python warns about some code each time it reads it. The app has had these warnings, so those of this reading are left out, and only those.
    Since 3.14 the filters can belong to a context. Before, they are the same list for all threads: there it all happens in one step of Python, and only
    while that step fails another thread can see ours.
    """
    step = partial(compile, source, NAME, 'exec', flags, True)
    context = getattr(_warnings, '_warnings_context', None)
    if context:
        return copy_context().run(_in_context, context, step)
    filters = getattr(sys.modules.get('warnings'), 'filters', None)                      # `catch_warnings` puts another list there for a while
    if type(filters) is not list:
        filters = _warnings.filters                          # nobody has loaded it yet, or it is a file of the app
    try:
        return [*map(call, (partial(filters.insert, 0, OURS), step, partial(filters.remove, OURS)))][1]
    except BaseException:
        filters.remove(OURS)
        raise


def _in_context(context, step):
    context.set(SimpleNamespace(_filters=[OURS], log=None))
    return step()


def _shape_of(code):
    """All of the code but its lines. The instructions only have numbers for the names and values in it."""
    values = tuple(_shape_of(value) if type(value) is CodeType else value if type(value) is frozenset else repr(value) for value in code.co_consts)
    return code.co_code, code.co_names, code.co_varnames, code.co_freevars, code.co_cellvars, values


def _position_of(code, at):
    """Where the source of this instruction stands, how many instructions right before it have the same one, and the line of the one before those."""
    before = [*islice(code.co_positions(), at // 2 + 1)]
    place, same = before[-1], 1
    while same < len(before) and before[-1 - same] == place:
        same += 1
    return place, same - 1, before[-1 - same][0] if same < len(before) else None


AWAITS = re.compile(rb'\b(?:await|yield)\b')


def _line_of(text, code, at):
    """
    The line of the call that runs. Python has one for it, but what waits behind an `await` stands at the `await`, and that can begin some lines above
    the call. None: nobody can tell, as in `await (a() if b else c())` in more than one line.
    """
    place, _, line_before = _position_of(code, at)
    line, end_line, column, _ = place
    if line is None or line > len(text.lines):
        return None
    source = text.lines[line - 1]
    if column is None:                                       # with `-X no_debug_ranges`
        is_open = len(re.findall(rb'[(\[{]', source)) != len(re.findall(rb'[)\]}]', source))
        return None if is_open and AWAITS.search(source) else line
    if end_line == line or not AWAITS.match(source, column):
        return line
    waiting = text.expression_at(*place)
    if type(waiting) not in (_ast.Await, _ast.YieldFrom):
        return line
    return line_before if type(waiting.value) in (_ast.Call, _ast.Name, _ast.Attribute, _ast.Subscript) else None


# Where a call has the text from that it sends: it stands in the call itself, the function made it in a variable of its own, nobody can tell,
# or the call is given no text of the function: it hands on what the function was given, or another function has the text.
IN_CALL, MADE, UNKNOWN, HANDED_ON = object(), object(), object(), object()
# How a text gets into the call: as it is, as a piece of something that is put together, or through another call. That one can give back the
# text, as `text('select …')` does, or the rows that it found: then the text was sent long ago.
AS_IT_IS, BUILT, RESULT = object(), object(), object()
BUILDS = ('format', 'format_map', 'join')                    # with a text before them or in them, they give the text with more in it
# By their names these give back the text that they are given: `text` of SQLAlchemy, which raw SQL goes through, and `textwrap.dedent`.
GIVES_BACK = ('text', 'dedent')
ADDED = 2                                                    # a value that is put to the one before it
MOST_MORE = 200                                              # texts around one query


def _given_to(code):
    """The names of what a function was given: its parameters, and what it has from the function around it."""
    return code.co_varnames[:code.co_argcount + code.co_kwonlyargcount + bool(code.co_flags & 4) + bool(code.co_flags & 8)] + code.co_freevars


def _below(node):
    for field in node._fields:
        each = getattr(node, field, None)
        yield from (one for one in (each if type(each) is list else [each]) if isinstance(one, _ast.AST))


def _all_below(node):
    left = [node]
    while left:
        yield (node := left.pop())
        left += _below(node)


OWN_NAMES = (_ast.ClassDef, _ast.Lambda)                     # what gets a value in there is another variable
ADDS = ('append', 'extend', 'insert', 'write')
# What gives a variable its value, and the field where that stands.
GIVES = {_ast.Assign: 'value', _ast.AugAssign: 'value', _ast.AnnAssign: 'value', _ast.NamedExpr: 'value', _ast.For: 'iter', _ast.AsyncFor: 'iter',
         _ast.comprehension: 'iter', _ast.withitem: 'context_expr'}


def _made_in(statements, code):
    """What the variables of this function get in it, by their names: each value, and whether it only adds to the one before it (ADDED), or is made of it."""
    found, left = {}, [*statements]
    while left:
        node = left.pop()
        if type(node) in FUNCTIONS:                          # it can send what it has from this one
            found.setdefault(node.name, []).extend((one, True) for one in _all_below(node) if type(one) is _ast.Name and one.id in code.co_cellvars)
            continue
        if type(node) in OWN_NAMES:
            continue
        left += _below(node)
        call = node.value if type(node) is _ast.Expr else None
        if type(call) is _ast.Call and type(call.func) is _ast.Attribute and type(call.func.value) is _ast.Name and call.func.attr in ADDS:
            found.setdefault(call.func.value.id, []).extend((one, ADDED) for one in call.args)
        value = getattr(node, GIVES.get(type(node), ''), None)
        pairs = [(target, value) for target in getattr(node, 'targets', None) or [getattr(node, 'target', None) or getattr(node, 'optional_vars', None)]] if value else []
        while pairs:
            target, each = pairs.pop()
            if type(target) is _ast.Name:
                is_added = ADDED if type(node) is _ast.AugAssign else any(type(one) is _ast.Name and one.id == target.id for one in _all_below(each))
                found.setdefault(target.id, []).append((each, is_added))
            elif type(target) is _ast.Starred:
                pairs.append((target.value, each))
            elif type(target) in (_ast.Tuple, _ast.List):
                is_pair = type(each) in (_ast.Tuple, _ast.List) and len(each.elts) == len(target.elts) and _ast.Starred not in map(type, target.elts + each.elts)
                pairs += zip(target.elts, each.elts) if is_pair else [(one, each) for one in target.elts]
    return found


def _source_of(expression, code, values, text):
    """
    Where the call has its text from, whether it puts it together with something else, whether every text came through another call, and every text
    that it can get, from the code and from globals. For that: what the call is given and what it is called on, and for a variable of the function
    what that is made of, step by step. A text that is only one of two possible values, and the other one can be what the function was given, as in
    `query or 'select …'`, proves nothing. Without any text in all of that, the texts of the function did not go into this call, whatever they look like.
    """
    if type(expression) in (_ast.Await, _ast.YieldFrom):
        expression = expression.value
    if type(expression) is _ast.Call:
        nodes, step = [*expression.args, *expression.keywords], expression.func
        while type(step) in (_ast.Attribute, _ast.Call, _ast.Subscript):  # what stands before the name of the call: `db` in `db.cursor().execute(query)`
            if type(step) is _ast.Call:
                nodes += [*step.args, *step.keywords]
            step = step.func if type(step) is _ast.Call else step.value
        nodes.append(step)                                   # `rows` in `rows.all()`
    elif type(expression) in (_ast.ListComp, _ast.SetComp, _ast.DictComp):                                     # before 3.12 the call is in there
        nodes = [expression]
    else:
        return UNKNOWN, False, False, (), ()
    given = {*_given_to(code)}
    own, made, seen, found, named = {*code.co_varnames, *code.co_cellvars, *given}, None, set(), [], []
    # Outside of a function a name can hold another value each time.
    is_module, is_unsure, is_possible, is_sure, is_in_call, is_built, is_direct = code.co_name == '<module>', False, False, False, False, False, False

    def value_of(node):
        return node.value if type(node) is _ast.Constant else dict.get(values, node.id) if type(node) is _ast.Name and node.id not in own else None

    def is_from_outside(value):
        """It is made of what the function was given, through any number of its variables, and of no text."""
        names, left = set(), [value]
        while left:
            for node in _all_below(left.pop()):
                if _is_sql(value_of(node)):
                    return False
                if type(node) is _ast.Name and node.id not in names:
                    names.add(node.id)
                    left += [one for one, _ in made.get(node.id, ())]
        return not names.isdisjoint(given)

    left = [(node, False, False, AS_IT_IS) for node in nodes]
    while left:
        node, is_made, is_choice, way = left.pop()
        kind = type(node)
        if kind is _ast.Name and node.id in own:
            if made is None:
                made = text.made_in(code)
                if made is None:
                    is_unsure, made = True, {}
            # An own name without a value that anybody saw, as that of an `import` or of `except … as`, holds no text of the function.
            if node.id in made and node.id not in seen:
                seen.add(node.id)
                is_choice = is_choice or node.id in given or any(not is_added and is_from_outside(value) for value, is_added in made[node.id])
                if way is AS_IT_IS and any(is_added is ADDED for _, is_added in made[node.id]):
                    way = BUILT
                left[:0] = [(value, True, is_choice, way) for value, _ in made[node.id]]                       # after all that stands in the call itself
            continue
        value = value_of(node)
        if type(value) in (str, tuple):
            (found if kind is _ast.Constant else named).append(value)
            if not _is_sql(value):
                continue
            if is_choice:
                is_possible = True
            else:
                is_sure, is_in_call, is_built, is_direct = True, is_in_call or not is_made, is_built or way is BUILT, is_direct or way is not RESULT
        elif kind is _ast.IfExp or kind is _ast.BoolOp and type(node.op) is _ast.Or:
            branches = [node.body, node.orelse] if kind is _ast.IfExp else node.values
            is_choice = is_choice or not all(any(_is_sql(value_of(one)) for one in _all_below(branch)) for branch in branches)
            left += [(branch, is_made, is_choice, way) for branch in branches]
        elif kind is _ast.Call:
            name = node.func.attr if type(node.func) is _ast.Attribute else None
            if name != 'replace':                            # there it is what it looks for, and what comes there
                inside = way if (name or getattr(node.func, 'id', None)) in GIVES_BACK else RESULT if name not in BUILDS else BUILT if way is AS_IT_IS else way
                left += [(one, is_made, is_choice, inside) for one in (*node.args, *node.keywords)]
            left.append((node.func, is_made, is_choice, BUILT if name in BUILDS and way is AS_IT_IS else way))
        else:
            is_unsure = is_unsure or is_module and kind is _ast.Name
            if kind in (_ast.BinOp, _ast.JoinedStr) and way is AS_IT_IS:
                way = BUILT
            left += [(one, is_made, is_choice, way) for one in _below(node)]
    if is_sure:
        return MADE if not is_in_call else IN_CALL, is_built, not is_direct, found, named
    return UNKNOWN if is_unsure or is_possible else HANDED_ON, False, False, found, named


def _assigned_in(code):
    """The globals that this function gives a value, the last query for example. What stands in them says nothing about its own code."""
    found, above = set(), 0
    for name, number in zip(code.co_code[::2], code.co_code[1::2]):
        number += above
        above = number << 8 if name == opmap['EXTENDED_ARG'] else 0
        if name == opmap['STORE_GLOBAL']:
            found.add(code.co_names[number])
    return found


def _values_in(code):
    """The values that stand in the code of a function, without what it says about itself."""
    is_first = code.co_flags & 0x4000000 if sys.version_info >= (3, 14) else code.co_flags & 2 and (code.co_name[0] != '<' or code.co_name == '<lambda>')
    return code.co_consts[1:] if is_first else code.co_consts


class Place:
    """
    A call in the code of the app, for one text of its file on the disk. `line`: where it is in there, None when nothing proves it.
    `own`: the texts in its code, or when somebody could read the call, those that it can get. `named`: those in the globals that the code names, or
    outside of a function `names`, because there they change. `builds`: it puts its text together with something else. `is_result`: its text came
    through another call, which can give back rows. `more`: the parts of every text that the call can get. `is_unread`: Python keeps no columns, so
    nobody can read the call.
    """
    __slots__ = ('code', 'now', 'file', 'line', 'block', 'spot', 'own', 'named', 'names', 'source', 'builds', 'is_result', 'more', 'has_texts', 'is_unread')

    def __init__(self, file, now, code, at, values):
        self.code, self.now, self.file = code, now, file.name            # with the code kept, no other one gets its id
        self.line, self.block, self.spot = None, '', ''
        self.own, self.named, self.names, self.source, self.more = NO_TEXTS, NO_TEXTS, (), UNKNOWN, ()
        self.builds = self.is_result = self.has_texts = self.is_unread = False
        traced = file.trace(code, now)
        if not traced:
            return
        text, code, here = traced
        self.line = _line_of(now, here, at)
        if self.line is None:
            return
        place, before, _ = _position_of(code, at)
        line, end_line, column, end_column = place
        statement, is_function = text.statement_at(line, column), code.co_name != '<module>'
        first = statement[0][0] if statement else 0
        if statement:
            self.block = f'{statement[2]}:{code.co_firstlineno - first if is_function else -1}'
        # The call and the loop over what it gives back can have the same place, so can two calls when Python keeps no columns.
        self.spot = f'{line - first}{"" if column is None else f":{column}-{end_line - first}:{end_column}"}{f".{before}" if before else ""}'
        if is_function:
            self.own = _texts_in(_values_in(code))
            named = {name: value for name in code.co_names if type(value := dict.get(values, name)) in (str, tuple)}
            if named:
                assigned = _assigned_in(code)
                self.named = _texts_in([value for name, value in named.items() if name not in assigned])
        else:
            # Around such a call is the whole file, with every text in it.
            around = self._statement_alone(text, statement, line, column)
            self.own, self.names = (_texts_in(around.co_consts), around.co_names) if around else (None, ())
        self.has_texts, self.is_unread = self.own != NO_TEXTS or self.named != NO_TEXTS, column is None     # with `-X no_debug_ranges`
        # A function without a text of its own can add something to the one that it is given.
        if (self.has_texts or self.names or is_function and str in map(type, code.co_consts)) and column is not None and self.own is not None:
            self.source, self.builds, self.is_result, found, named = _source_of(text.expression_at(*place), code, values, text)
            self.more = _parts_of(found + named)
            if is_function and self.source in (IN_CALL, MADE):
                self.own, self.named = _texts_in(found), _texts_in(named)    # a text for another call of the function says nothing about this one

    @staticmethod
    def _statement_alone(text, statement, line, column):
        try:
            is_sure = statement and (column is not None or sum(begin[0] <= line <= end[0] for begin, end, _ in text.statements) == 1)
            return is_sure and _compiled(text.part(*statement[0], *statement[1]))
        except Exception:
            return None


# The signs for a value in a query, and the braces that `format` fills.
VALUE = re.compile(r'\?|%%|%(?:\(\w+\))?[a-z]|(?<![:\w]):[a-z_]\w*|\$\d+|\{[^{}]*\}', re.I)
# One of them or the value itself, and what stands between two values. The end of a long query can be missing, and with it the second quote.
A_VALUE = re.compile(rf"'[^']*(?:'|$)|{VALUE.pattern}|\b(?:null|true|false|default)\b|\b\d[\w.]*|[,()\[\]+-]", re.I)
# The main table of a query is the first one in it. With its schema, and with the quotes of every database.
A_NAME = r'(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)'
TABLE = re.compile(rf'\b(?:from|into|update(?: only)?|truncate(?: table)?) {A_NAME}(?: ?\. ?{A_NAME})*', re.I)
START = re.compile(r'(?:select|insert|update|delete|with|merge|replace|truncate)\b', re.I)
BEGINS = re.compile(rf'\s*{START.pattern}\s', re.I)           # `'replace'` alone can be anything
NO_TEXTS = ({}, [])


def _evened(text):
    return ' '.join(text.split())


def _is_sql(value):
    """A text with a table in it or the beginning of a query, or a tuple with such texts."""
    if type(value) is tuple:
        texts = _texts_in(value)
        return bool(texts and texts[0])
    return _has_table(value) or type(value) is str and BEGINS.match(value) is not None


def _has_table(value):
    if type(value) is not str or len(value) > MOST_TEXT:
        return False
    key = hash(value)
    found = known_texts.get(key)
    if found is None:
        found = TABLE.search(_evened(value)) is not None     # up to half a millisecond
        if len(known_texts) >= MOST_KEPT:
            known_texts.clear()
        known_texts[key] = found
    return found


def _parts_of(values):
    """Every text in these values without the signs, the longest first."""
    texts = islice((text for value in values for text in (value if type(value) is tuple else (value,)) if type(text) is str and len(text) <= MOST_TEXT), MOST_MORE)
    return sorted({part for text in texts for part in map(str.strip, VALUE.split(_evened(text))) if part}, key=len, reverse=True)


def _texts_in(values):
    """Those of these values that are a text with a table in it, by the tables, and those that only begin a query. Each in its parts without the signs. None: too many values."""
    tables, starts, left, count = {}, [], [values], 0
    while left:
        each = left.pop()
        count += len(each)
        if count > MOST_VALUES:
            return None
        for value in each:
            if type(value) is tuple:
                left.append(value)
            elif type(value) is str and len(value) <= MOST_TEXT:
                text = _evened(value)
                names = TABLE.findall(text)
                if names or START.match(text):
                    parts = [part for part in map(str.strip, VALUE.split(text)) if part]
                    if not parts:
                        continue                             # JSON for example, which is all in braces
                    for name in {*names}:
                        tables.setdefault(name, []).append(parts)
                    if not names:
                        starts.append(parts)
    return tables, starts
