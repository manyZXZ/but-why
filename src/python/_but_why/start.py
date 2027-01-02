"""What the tool does when a Python process of the app starts. It runs while this module is loaded, so once in a process."""
from importlib import import_module

from .guard import quietly
from .hooks import when_loaded

# The parts of the tool: the module, the step in it that begins its work, and the library of the app that it waits for. Then the step
# gets the module of that library. None: it begins at once.
PARTS: list[tuple[str, str, str | None]] = [
    ('link', 'start', None),
]


def _begin(part: str, step: str, *library) -> None:
    name = f'{__package__}.{part}'
    try:
        module = import_module(name)
    except ModuleNotFoundError as error:
        if error.name != name:
            raise
        return                                               # this part is not written yet
    getattr(module, step)(*library)


for _part, _step, _library in PARTS:
    if _library is None:
        quietly(_begin, _part, _step)
    else:
        when_loaded(_library, lambda module, part=_part, step=_step: _begin(part, step, module))
