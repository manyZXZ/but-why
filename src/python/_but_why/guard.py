import os
import sys
from _frozen_importlib_external import PathFinder            # what `import` itself asks for a file
from collections.abc import Callable, Iterator
from functools import cache
from importlib import import_module
from itertools import takewhile
from time import monotonic

_VALUES = 'base64 binascii datetime decimal numbers platform struct sysconfig uuid weakref zoneinfo'
_WEB = f'''{_VALUES} annotationlib ast bisect bz2 calendar compression contextlib csv email fnmatch glob grp hashlib hmac http ipaddress locale lzma math pathlib
    quopri random shutil string tempfile textwrap typing urllib warnings zipfile zlib'''
_LOGS = f'''{_VALUES} codeop contextlib fnmatch glob hashlib hmac http ipaddress linecache logging math pathlib string textwrap token tokenize traceback urllib warnings'''
_ASYNC = f'{_WEB} {_LOGS} asyncio concurrent dataclasses dis fcntl heapq inspect select selectors signal ssl subprocess'
# The modules of Python that come with a part of the tool, in one Python or another, where the part is loaded after the start. `connection` is what the link
# loads for its first one. test/python-modules.test.mjs holds them against what is really loaded.
NEEDS = {part: frozenset(names.split()) for part, names in {
    'connection': '''base64 binascii bisect calendar datetime email hashlib hmac http ipaddress locale math quopri random ssl string struct urllib warnings''',
    'frameworks': _WEB,
    'logs': _LOGS,
    'asgi': _ASYNC,
    'django_': _ASYNC,
    'sqlite': f'{_VALUES} contextlib hashlib ipaddress math urllib warnings',
    'psycopg3': f'{_VALUES} annotationlib ast contextlib hashlib math select selectors typing',
    'mysql': f'{_VALUES} string',
}.items()}
_ALL = frozenset().union(*NEEDS.values())
_LIBRARY = os.path.dirname(os.__file__)
_PATIENCE = 0.5                                              # s the import hooks of the app may hold it up, all names together
_PROGRAM = (getattr(sys, 'argv', None) or [''])[0]           # now: `flask` puts another one in its place
if _PROGRAM and _PROGRAM[0] != '-':
    _PROGRAM = os.path.abspath(_PROGRAM)                     # the app may go to another folder
_real = os.path.normpath if os.name == 'nt' else os.path.realpath                        # Python follows a link to the program, but not on Windows

_on = True
_ends: list[Callable[[str], None]] = []


def when_off(step: Callable[[str], None]) -> None:
    """What to let go of when the tool is turned off. The step gets the reason."""
    _ends.append(step)


def is_production(name: str | None) -> bool:
    """As in rules.ts."""
    return name is not None and name.strip().lower() == 'production'


def is_on() -> bool:
    # An app may read its settings from a file after its start.
    if _on and is_production(os.environ.get('NODE_ENV')):
        turn_off('production')
    return _on


def turn_off(reason: str) -> None:
    """Ends the tool's work in this process: every hook lets the app through from now on. Only the first call counts."""
    global _on
    _on = False
    while _ends:
        try:
            _ends.pop(0)(reason)                             # taken out first, so that no other thread does it too
        except Exception:
            pass                                             # the tool is off already


@cache
def _alike(folder: str) -> frozenset[str]:
    """What in this folder may have the name of such a module. Read once in a process."""
    try:
        return _ALL.intersection(entry.partition('.')[0] for entry in os.listdir(folder))
    except OSError:
        return _ALL                                          # a zip, or what an import hook of the app reads: `PathFinder` knows. Or not there


@cache
def _is_command() -> bool:
    """
    Whether an installed program runs, such as `flask run` or uvicorn. Such a one puts the current folder into the path by itself, but only later, and then the
    app would get the module that the tool has loaded.
    """
    user = getattr(sys.modules.get('site'), 'USER_BASE', None)                           # of `pip install --user`. Debian has its own in /usr/local
    places = [os.path.dirname(sys.executable or ''), *(os.path.join(base, name) for base in (sys.prefix, user, '/usr/local') if base for name in ('bin', 'Scripts'))]
    return _PROGRAM == '-m' or _PROGRAM.lower().endswith('.exe') or os.path.dirname(_real(_PROGRAM)) in map(_real, places)


@cache
def _own_folder() -> str:
    """What Python puts in front of the path for this program: the folder or the zip that runs, or the folder of the file."""
    if _PROGRAM.startswith('-') or not _PROGRAM:
        return ''
    return _PROGRAM if PathFinder.find_spec('__main__', [_PROGRAM]) else os.path.dirname(_real(_PROGRAM))


def _path() -> Iterator[str]:
    """
    Where `import` looks, and where it will look once the program runs: a `sitecustomize` of the app may load a library before its folder is in the path. A child
    of `multiprocessing` starts as `-c`, but once it runs it has the path of its parent, without the current folder.
    """
    is_early = getattr(getattr(sys.modules.get('site'), '__spec__', None), '_initializing', False)
    has_own = not sys.flags.safe_path and (_PROGRAM != '-c' or is_early)
    for folder in (*[''] * _is_command(), *[_own_folder()] * has_own, *sys.path):
        if isinstance(folder, str):
            try:
                yield os.path.abspath(folder)
            except OSError:
                pass                                         # the current folder is not there any more


def _file_of(name: str, spec) -> str:
    """The file of the app that a module of this name comes from, or '' if it is Python's own. With its folder, if that is not the one of the program."""
    if spec.origin in ('built-in', 'frozen'):
        return ''
    if not spec.has_location:
        return name                                          # an import hook has made it out of something else
    folder, file = os.path.split(spec.origin)
    if spec.submodule_search_locations is not None:
        folder, file = os.path.dirname(folder), f'{name}/{file}'
    if folder == _LIBRARY or os.path.basename(folder) in ('DLLs', 'lib-dynload') or os.path.exists(os.path.join(folder, 'os.py')):
        return ''                                            # also if the path names the folder of Python in another way
    folder = os.path.abspath(folder)
    return file if os.path.normcase(folder) == os.path.normcase(os.path.abspath(_own_folder())) else os.path.join(folder, file).replace(os.sep, '/')


def _ask(finder, name: str, path: list[str] | None = None) -> str | None:
    """What a finder would give for this name, as `_file_of` says it. None: nothing. It may be one of the app: if it fails here, it fails again when it counts."""
    try:
        spec = finder.find_spec(name, path, None)            # all three, as `import` does it
        return _file_of(name, spec) if spec and (spec.loader or not path) else None      # a folder without an `__init__.py` does not come before a module
    except Exception:
        return None


def _in_the_way(part: str) -> str:
    """The file of the app that Python would load for a module which this part needs and nobody has loaded yet, or ''."""
    names = {name for name in NEEDS.get(part, ()) if name not in sys.modules}.difference(sys.builtin_module_names)
    until = monotonic() + (_PATIENCE if part != 'connection' else 60)                    # the link looks on a thread of its own, where nobody waits for it
    for finder in takewhile(lambda finder: finder is not PathFinder, list(sys.meta_path)):                   # an import hook of the app comes before the path
        for name in sorted(names):
            file = _ask(finder, name)
            if file:
                return file
            if file is not None:
                names.remove(name)
            if monotonic() > until:
                raise TimeoutError                           # loading would ask it as often
    for folder in _path() if names else ():
        if folder == _LIBRARY:
            break                                            # from here on Python finds its own first
        for name in sorted(names & _alike(folder)) if os.path.basename(folder) != 'DLLs' else ():            # its own too, on Windows
            file = _ask(PathFinder, name, [folder])
            if file is not None:
                return file
    return ''


def _loaded_by_app(part: str) -> str:
    """The same for what the app has loaded already."""
    for name in sorted(NEEDS.get(part, ())):
        try:
            file = _file_of(name, object.__getattribute__(sys.modules[name], '__spec__'))                    # a plain look at a lazy module would load it
        except Exception:
            continue                                         # not loaded, or not by `import`
        if file:
            return file
    return ''


def load(part: str, *modules: str) -> str:
    """
    Loads what a part of the tool needs. Not where that would run a file of the app, before the app does or where it never does: then it gives the name of
    that file, and has loaded nothing. What the app has loaded itself is only in the way if the tool cannot do with it.
    """
    file = _in_the_way(part)
    if file:
        return file
    try:
        for module in modules:
            import_module(module)
    except Exception:
        file = _loaded_by_app(part)
        if not file:
            raise
    return file


def reason_of(error: BaseException) -> str:
    """The kind of an error and where in the tool it came up, for the terminal. Never its message: Python puts values into it, which may be the app's."""
    try:
        reason, place, at = type(error).__name__, '', error.__traceback__
        while at is not None:
            file = at.tb_frame.f_code.co_filename
            if os.path.dirname(file) == os.path.dirname(__file__):
                place = f' in {os.path.basename(file)}:{at.tb_lineno}'
            at = at.tb_next
        return reason + place
    except Exception:
        return 'an error'


def quietly(step: Callable, *args, default=None):
    """Runs a step of the tool itself, never a call of the app. Its first error turns the tool off."""
    if not is_on():
        return default
    try:
        return step(*args)
    except Exception as error:
        turn_off(reason_of(error))
        return default
