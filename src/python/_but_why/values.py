"""A value of the app as the collector takes it: a scalar, or what `Packed` in src/shared/protocol.ts says.

Nothing of the app is called. Only the known types are looked into, with the methods of the base class.
"""
import json
from base64 import b64encode
from datetime import date, datetime, time, timezone
from decimal import Decimal
from uuid import UUID
from zoneinfo import ZoneInfo

MAX_TEXT = 2_000        # a longer text is not kept by the history
LONGEST = 100_000       # a longer one is not sent
DEEPEST = 12
SAFE = 2 ** 53          # JSON.parse rounds whole numbers beyond this
WIDEST = 1_000          # a Decimal with a larger exponent keeps it, its digits would fill the memory


class _Unknown(Exception):
    """Nobody can tell what this is."""


class _TooLong(Exception):
    pass


def packed(value):
    try:
        room = [LONGEST]
        plain = _plain(value, 0, room)
        kind = type(value)
        if issubclass(kind, (bytes, bytearray, memoryview)):
            return {'omitted': True, 'hex': plain}
        if issubclass(kind, (dict, list, tuple, set, frozenset)):
            # `room` held no more than surely fits in. How long the JSON is, is known now.
            if len(json.dumps(plain, ensure_ascii=False, separators=(',', ':'))) > LONGEST:
                raise _TooLong
            return {'omitted': True, 'was': plain}
        if type(plain) is str and _length(plain) > MAX_TEXT:
            return {'omitted': True, 'was': plain}
        return plain
    except _TooLong:
        return {'omitted': True, 'cut': True}
    except Exception:
        return {'omitted': True}


def _length(text):
    """As JavaScript counts it."""
    if len(text) > MAX_TEXT or len(text) * 2 <= MAX_TEXT:
        return len(text)
    return len(text) + sum(1 for sign in text if sign > '\uffff')


def _spend(room, count):
    room[0] -= count
    if room[0] < 0:
        raise _TooLong


def _text(text, room):
    _spend(room, len(text))
    try:
        text.encode()
    except UnicodeEncodeError:      # a lone half of a pair cannot be sent
        text = text.encode('utf-16', 'surrogatepass').decode('utf-16', 'replace')
    return text


def _plain(value, depth, room):
    """What JSON can say of the value. `room`: how many letters may still come. Never more is taken from it than the
    JSON takes, so nothing that fits is cut, and the walk over a value that does not fit ends soon."""
    if depth:
        _spend(room, 2)         # the least that a part and its comma take
    kind = type(value)
    if value is None or kind is bool:
        return value
    if issubclass(kind, str):
        return _text(str.__str__(value), room)
    if issubclass(kind, int):
        number = int.__int__(value)
        if not -SAFE <= number <= SAFE:
            return _text(int.__repr__(number), room)
        return number
    if issubclass(kind, float):
        number = float.__float__(value)
        if number != number:
            return 'NaN'
        if number in (float('inf'), float('-inf')):
            return 'Infinity' if number > 0 else '-Infinity'
        return number
    if issubclass(kind, Decimal):
        plain = Decimal.is_finite(value) and -WIDEST < Decimal.adjusted(value) < WIDEST and Decimal.as_tuple(value).exponent > -WIDEST
        return _text(Decimal.__format__(value, 'f') if plain else Decimal.__str__(value), room)
    if issubclass(kind, (datetime, time)):
        base = datetime if issubclass(kind, datetime) else time
        zone = base.tzinfo.__get__(value)
        if zone is not None and type(zone) not in (timezone, ZoneInfo):      # a zone of the app would be called
            raise _Unknown
        return _text(datetime.isoformat(value, ' ') if base is datetime else time.isoformat(value), room)
    if issubclass(kind, date):
        return _text(date.isoformat(value), room)
    if issubclass(kind, UUID):
        return _text(UUID.__str__(value), room)
    if issubclass(kind, (bytes, bytearray, memoryview)):
        return _forms(value, kind, room) if depth else _hex(value, kind, room)
    if issubclass(kind, dict):
        if depth >= DEEPEST:
            return []
        return {_key(key, at, room): _part(item, depth + 1, room) for at, (key, item) in enumerate(dict.items(value))}
    for base in (list, tuple, set, frozenset):
        if issubclass(kind, base):
            return [] if depth >= DEEPEST else [_part(item, depth + 1, room) for item in base.__iter__(value)]
    raise _Unknown


def _part(value, depth, room):
    """A part of a list or of JSON. What nobody can tell does not take the rest with it."""
    try:
        return _plain(value, depth, room)
    except _TooLong:
        raise
    except Exception:
        _spend(room, 22)        # the brackets below
        # Deeper than the collector looks: there it counts as a possible secret, if the name over it is one.
        deep = []
        for _ in range(DEEPEST - 1):
            deep = [deep]
        return deep


def _hex(value, kind, room):
    if kind is memoryview:
        _spend(room, value.nbytes * 2)
        return value.tobytes().hex()
    base = bytes if issubclass(kind, bytes) else bytearray
    _spend(room, base.__len__(value) * 2)
    return base.hex(value)


def _forms(value, kind, room):
    """Bytes inside of a list or of JSON, in the forms in which `Secrets.bytes` in src/shared/value.ts looks for them."""
    hexed = _hex(value, kind, room)
    raw = bytes.fromhex(hexed)
    forms = [hexed, b64encode(raw).decode().rstrip('=')]
    text = raw.decode('latin-1').rstrip('\0')          # MySQL fills a BINARY up
    if text and all(' ' <= sign <= '~' for sign in text):
        forms.append(text)
    _spend(room, sum(map(len, forms[1:])))
    return forms


def _key(key, at, room):
    if key is None or type(key) is bool:
        return {None: 'null', True: 'true', False: 'false'}[key]
    if issubclass(type(key), (str, int, float)):
        return str(_plain(key, 1, room))
    return f'?{at}'

