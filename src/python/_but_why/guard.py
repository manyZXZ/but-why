import os
from collections.abc import Callable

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
