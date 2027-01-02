import sys
from collections.abc import Callable, Iterable
from types import ModuleType

from .guard import is_on, quietly

_steps: dict[str, list[Callable[[ModuleType], None]]] = {}
_late: dict[str, list[Callable[[ModuleType], None]]] = {}    # steps for a module that is half loaded, without a loader of the tool
_loading: set[str] = set()                                   # by a loader of the tool, which runs the steps at the end
_Spec = type(sys.__spec__)


def when_loaded(module: str, step: Callable[[ModuleType], None]) -> None:
    """
    Runs the step once the app has loaded the module, again when it is loaded anew, and now if it is loaded already. A folder without an
    `__init__.py` has no loader: as a module it gets to its step only if it is loaded already.
    """
    _steps.setdefault(module, []).append(step)
    if not any(isinstance(finder, _Finder) for finder in sys.meta_path):
        sys.meta_path.insert(0, _Finder())
    loaded = sys.modules.get(module)
    if loaded is None or module in _loading:
        return
    try:
        spec = object.__getattribute__(loaded, '__spec__')   # a plain look at a lazy module would load it
    except AttributeError:
        spec = None
    if isinstance(getattr(spec, 'loader', None), _Loader):
        return                                               # not loaded yet, and that loader will run the step
    if not getattr(spec, '_initializing', False):
        quietly(step, loaded)
    elif type(spec) in (_Spec, _HalfLoaded):
        _late.setdefault(module, []).append(step)
        spec.__class__ = _HalfLoaded


def _run(steps: Iterable[Callable[[ModuleType], None]], module: ModuleType) -> None:
    for step in steps:                                       # not of a copy: another thread may add one meanwhile
        quietly(step, module)


class _HalfLoaded(_Spec):
    """The spec of a module that was in the middle of its loading when a step came. The last thing Python does then is to set `_initializing`."""

    def __setattr__(self, name, value):
        if name == '_initializing' and not value:
            loaded = sys.modules.get(self.name)
            if loaded is not None:                           # else it has failed
                _run(_late.get(self.name, ()), loaded)
            _late.pop(self.name, None)
        super().__setattr__(name, value)                     # only now, because other threads that import the module wait for it
        if name == '_initializing' and not value:
            self.__class__ = _Spec


class _Finder:
    """Finds nothing by itself. It asks the others, and puts the steps behind the loader of a module that has some."""

    def find_spec(self, name, path=None, target=None):
        if name not in _steps or not is_on():
            return None
        finders = iter(list(sys.meta_path))
        for finder in finders:                               # those before this one have been asked already
            if finder is self:
                break
        for finder in finders:
            if not hasattr(finder, 'find_spec'):
                if sys.version_info < (3, 12):
                    return None                              # this Python asks such an old one in another way, so it has to go on by itself
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                # A finder may keep its specs, or have asked all the others itself.
                if hasattr(spec.loader, 'exec_module') and not isinstance(spec.loader, _Loader):
                    spec.loader = _Loader(spec.loader)
                return spec
        return None


class _Loader:
    """Stands in for the real loader until the module runs, then leaves its place to it."""

    def __init__(self, loader):
        self._loader = loader

    def __getattr__(self, name):
        if name == '_loader':
            raise AttributeError(name)                       # `copy` asks for a method before the copy has a loader
        return getattr(self._loader, name)                   # for who only asks where a module is, such as `python -m`

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        spec = getattr(module, '__spec__', None)             # none in a module that the app has made by hand
        name = getattr(spec, 'name', module.__name__)
        # Another finder may have put a loader of its own around this one, which is then the one that the app sees.
        if getattr(spec, 'loader', None) is self:
            spec.loader = self._loader
        if getattr(module, '__loader__', None) is self:
            module.__loader__ = self._loader
        if name in _loading:                                 # inside of another loader of the tool, which runs the steps
            return self._loader.exec_module(module)
        _loading.add(name)
        try:
            self._loader.exec_module(module)
            _run(_steps.get(name, ()), sys.modules.get(name, module))                    # a module may put another one in its place
        finally:
            _loading.discard(name)


# Python leaves the frames of its own import system out of tracebacks, and does not count them for the `stacklevel` of a warning. It knows them
# by this name. Without it the app would read of an error in hooks.py, and a library could not warn the line that imports it.
for _function in (_Finder.find_spec, _Loader.create_module, _Loader.exec_module):
    _function.__code__ = _function.__code__.replace(co_filename='<frozen importlib._bootstrap>')
