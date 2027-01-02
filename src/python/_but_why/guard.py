import os
import sys
from _frozen_importlib_external import PathFinder            # what `import` itself asks for a file
from collections.abc import Callable
from functools import cache
from importlib import import_module

_VALUES = 'base64 binascii datetime decimal numbers platform struct sysconfig uuid weakref zoneinfo'
_WEB = f'''{_VALUES} annotationlib ast bisect bz2 calendar compression contextlib csv email fnmatch grp hashlib hmac http ipaddress locale lzma math pathlib
    quopri random shutil string tempfile textwrap typing urllib warnings zipfile zlib'''
_LOGS = f'''{_VALUES} codeop contextlib hashlib hmac http ipaddress linecache logging math pathlib string textwrap token tokenize traceback urllib warnings'''
_ASYNC = f'{_WEB} {_LOGS} asyncio concurrent dataclasses dis fcntl heapq inspect select selectors signal ssl subprocess'
# The modules of Python that come with a part of the tool, in one Python or another, where the part is loaded after the start. `connection` is what the link
# loads for its first one. test/python-modules.test.mjs holds them against what is really loaded.
NEEDS = {part: frozenset(names.split()) for part, names in {
    'connection': '''base64 binascii bisect calendar datetime email hashlib hmac http ipaddress locale math quopri random ssl string struct urllib warnings''',
    'frameworks': _WEB,
    'logs': _LOGS,
    'asgi': _ASYNC,
    'django_': _ASYNC,
    'sqlite': f'{_VALUES} hashlib ipaddress math urllib warnings',
    'psycopg3': f'{_VALUES} annotationlib ast contextlib hashlib math select selectors typing',
    'mysql': _VALUES,
}.items()}
_ALL = frozenset().union(*NEEDS.values())
_LIBRARY = os.path.dirname(os.__file__)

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
        return _ALL.intersection(entry.partition('.')[0] for entry in os.listdir(folder or '.'))
    except OSError:
        return frozenset()                                   # a zip, or not there


def _in_the_way(part: str, is_loaded: bool) -> str:
    """
    The file of the app that has the name of a module which this part needs, or ''. `is_loaded`: one that the app has loaded, else one that it has not.
    The current folder counts too: `flask run` and uvicorn put it into the path only later, and then the app would get the module that the tool has loaded.
    """
    names = NEEDS.get(part, frozenset()).difference(sys.builtin_module_names)
    for folder in ('', *sys.path) if names else ():
        if folder == _LIBRARY:
            break                                            # from here on Python finds its own first
        for name in sorted(names & _alike(folder)) if os.path.basename(folder) != 'DLLs' else ():            # its own too, on Windows
            spec, loaded = PathFinder.find_spec(name, [folder]), sys.modules.get(name)
            if not spec or not spec.loader or is_loaded != (loaded is not None):
                continue                                     # a folder without an `__init__.py` has no loader, and does not come before a module
            if os.path.exists(os.path.join(folder, 'os.py')):
                return ''                                    # the folder of Python after all, written in another way
            if loaded is None or getattr(loaded, '__file__', None) == spec.origin:
                return f'{name}/__init__.py' if spec.submodule_search_locations else os.path.basename(spec.origin)
    return ''


def load(part: str, *modules: str) -> str:
    """
    Loads what a part of the tool needs. Not where that would run a file of the app, before the app does or where it never does: then it gives the name of
    that file, and has loaded nothing. What the app has loaded itself is only in the way if the tool cannot do with it.
    """
    file = _in_the_way(part, False)
    if file:
        return file
    try:
        for module in modules:
            import_module(module)
    except Exception:
        file = _in_the_way(part, True)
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
