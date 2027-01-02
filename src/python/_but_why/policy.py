"""Who gets the tool's script, and who an answer: the rules of src/preload/http.ts and src/shared/{page,policy,proof}.ts.

Both sides are held against test/fixtures/page-cases.json. A rule that changes here or there gets an example first. Where this side says
something else on purpose, the example has the mark `python`.
What JavaScript and Python read differently in a pattern is written out: without `re.A` a digit, a letter and the other case of `s` may be
one of another script, `$` also stands before a last line break, and white space is not the same. So: `re.A`, `fullmatch` and SPACE.
"""
import re
from collections.abc import Iterable, Mapping
from hashlib import sha256
from hmac import compare_digest
from ipaddress import IPv4Address, IPv6Address

OWN = '/__but-why/'
# What `trim` and `\s` of JavaScript take for white space.
SPACE = '\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
NAME_LENGTH = 60

Headers = Mapping[str, str]                                  # of a request, as `headers_of` makes them

# The ports that go without saying.
_PORTS = {'http:': '80', 'https:': '443'}
# A name or an address of this machine, with or without a port.
_LOCAL = re.compile(r'(?:localhost|[\w.-]+\.localhost|\[?(?:::1|(?:::ffff:)?127(?:\.\d+){3})\]?)(?::\d+)?', re.A | re.I)


def headers_of(pairs: Iterable[tuple[str, str]]) -> dict[str, str]:
    """The headers of a request by their small names, as Node joins those that came more than once. An ASGI server gives them as bytes:
    they have to be decoded as Latin-1 first, which takes every byte."""
    headers: dict[str, str] = {}
    for name, value in pairs:
        name = name.lower()
        if name not in headers:
            headers[name] = value
        elif name not in ('host', 'referer'):                # of these the first one counts
            headers[name] += ('; ' if name == 'cookie' else ', ') + value
    return headers


# Names and addresses: page.ts

def is_local_name(name: str) -> bool:
    """`LOCAL` of page.ts."""
    return _LOCAL.fullmatch(name) is not None


def host_at(protocol: str, host: str) -> str:
    """A `Host` as a browser writes it, without a port that goes without saying. A server in front of the app may add it."""
    parts = re.fullmatch(r'(.*):(\d+)', host, re.A | re.S)
    return parts[1] if parts and parts[2] == _PORTS.get(protocol) else host


# What the Content-Security-Policies of a page let it do with its own server: policy.ts

def _sources_of(policies: str, names: list[str]) -> list[list[str]]:
    """For each policy the sources of the first of these rules that it has, `*` if it has none of them. Capital letters count in a nonce only."""
    def read(policy: str) -> list[str]:
        rules = [[word if re.match("'nonce-", word, re.A | re.I) else word.lower() for word in re.split(f'[{SPACE}]+', rule.strip(SPACE))]
                 for rule in policy.split(';')]
        # A rule without a source lets nothing through: an empty list counts.
        return next((rule[1:] for name in names for rule in rules if rule[0] == name), ['*'])
    return [read(policy) for policy in policies.split(',')]


def _nonces_of(sources: list[str]) -> list[str]:
    found = (re.fullmatch(r"'nonce-([\w+/=-]+)'", source, re.A | re.I) for source in sources)
    return [one[1] for one in found if one]


def _covers(source: str, origin: str) -> bool:
    """Whether a source is the server at `origin`. Without a port it means the usual one. `http:` covers `https:` too, with a port only the usual one."""
    at = re.fullmatch(r'(\w+:)//([^\n\r\u2028\u2029]*?)(?::(\d+))?', origin, re.A)
    protocol, name, port = at.groups('') if at else ('', '', '')
    if source in ("'self'", '*', 'http:', protocol):
        return True
    to = re.fullmatch(r'(?:(\w+:)//)?([^/:]+)(?::(\d+|\*))?/?', source, re.A)
    scheme, server, its_port = to.groups('') if to else ('', '', '')
    scheme = scheme or protocol
    here, there = port or _PORTS.get(protocol), its_port or _PORTS.get(scheme)
    ports = ('*', here) if scheme == protocol else ('*', '80', '443') if here == '443' else ('*',)
    return scheme in (protocol, 'http:') and there in ports and (server in ('*', name) or (server.startswith('*.') and name.endswith(server[1:])))


def may_ask(policies: str, origin: str) -> bool:
    """Whether a page of this origin may send requests to its own server."""
    return all(any(_covers(source, origin) for source in sources) for sources in _sources_of(policies, ['connect-src', 'default-src']))


def may_reach(policies: str, address: str) -> bool:
    """Whether it may also send them to this other server."""
    return all(any(source != "'self'" and _covers(source, address) for source in sources) for sources in _sources_of(policies, ['connect-src', 'default-src']))


def nonce_for(policies: str, origin: str) -> str | None:
    """The nonce with which a page of this origin runs a script of its own server, '' if it needs none. None: it runs none, or it is in a
    sandbox and no page of that server any more."""
    for rights in _sources_of(policies, ['sandbox']):
        if '*' not in rights and not {'allow-scripts', 'allow-same-origin'} <= set(rights):
            return None
    rules = _sources_of(policies, ['script-src-elem', 'script-src', 'default-src'])

    def lets(sources: list[str], nonce: str) -> bool:
        by_address = "'strict-dynamic'" not in sources and any(_covers(source, origin) for source in sources)
        return by_address or nonce in _nonces_of(sources)
    nonces = [nonce for sources in rules for nonce in _nonces_of(sources)]
    return next((nonce for nonce in [*nonces, ''] if all(lets(sources, nonce) for sources in rules)), None)


# Who has sent a request: http.ts

_ORIGIN = re.compile(r'(https?:)//([\w.-]+|\[[\da-f:]+\])(?::(0|[1-9]\d{0,4}))?', re.A | re.I)
_ENDS_IN_NUMBER = re.compile(r'(?:.*\.)?(?:\d+|0x[\da-f]*)\.?', re.A)


def _page_of(origin: str) -> tuple[str, str] | None:
    """The protocol and the host of the page that wrote this `Origin`. None: no browser writes it like that.

    `URL` in JavaScript makes a good one of much else, as `http:localhost` or `http://127.1`. Here that is a page of nobody."""
    parts = _ORIGIN.fullmatch(origin)
    if not parts:
        return None
    protocol, name, port = parts[1].lower(), parts[2].lower(), parts[3]
    try:
        if name[0] == '[':
            address = IPv6Address(name[1:-1])
            is_written_so = f'[{address}]' == name and address.ipv4_mapped is None     # whose text depends on the version of Python
        else:
            is_written_so = not _ENDS_IN_NUMBER.fullmatch(name) or str(IPv4Address(name)) == name
    except ValueError:
        return None
    if not is_written_so or int(port or 0) > 65_535:
        return None
    return protocol, host_at(protocol, f'{name}:{port}' if port else name)


def is_foreign(headers: Headers) -> bool:
    """Whether a page of another website or of another server sent this request."""
    origin = headers.get('origin')
    if origin is None:
        return False
    page = _page_of(origin)
    return page is None or page[1] != host_at(page[0], headers.get('host', '').lower())


def is_own_form(headers: Headers) -> bool:
    """Under `Referrer-Policy: no-referrer` the server's own forms send `Origin: null`, as those of another website do. For a page only:
    the tool itself takes no such request."""
    return headers.get('origin') == 'null' and headers.get('sec-fetch-site') == 'same-origin'


def _way_of(headers: Headers, client: str | None) -> tuple[list[str], list[str]]:
    """The names that a request calls this server by, and the addresses that it comes from. A tunnel may write the server's own name into
    `Host` and `Origin`: it says elsewhere who the visitor is and what they asked for."""
    def listed(name: str) -> list[str]:
        return [one for one in (part.strip(SPACE) for part in headers.get(name, '').split(',')) if one]

    def forwarded(name: str) -> list[str]:                   # an empty one counts: somebody is hidden there
        found = re.findall(name + r'=("[^"]*"|[^;,]*)', headers.get('forwarded', ''), re.A | re.I)
        return [one.replace('"', '').strip(SPACE) for one in found]
    addresses = [one for name in ('x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip') for one in listed(name)]
    return [headers.get('host', ''), *listed('x-forwarded-host'), *forwarded('host')], [client or '', *addresses, *forwarded('for')]


def is_local(headers: Headers, client: str | None) -> bool:
    """Whether a request was sent on this machine, to this machine. Not so: a phone in the same network, a visitor who comes through a
    tunnel. `client`: the address of the other side as the server gives it, before anything of the app has changed it."""
    names, addresses = _way_of(headers, client)
    return all(is_local_name(one) for one in names + addresses)


# What a request is for: http.ts

def opens_page(method: str, headers: Headers) -> bool:
    """Whether a browser opens a page with this request."""
    target = headers.get('sec-fetch-dest')
    # At a name that is neither HTTPS nor localhost the browser does not say what it wants the answer for. Of a page load that the app's
    # service worker hands on it says `empty`, but also of a file that it saves: that one does not ask for HTML. A frame gets no script.
    is_unsaid = target is None or (target == 'empty' and headers.get('sec-fetch-mode') == 'navigate')
    return method != 'HEAD' and (target == 'document' or (is_unsaid and 'text/html' in headers.get('accept', '')))


def is_opened(method: str, headers: Headers) -> bool:
    """`opened` in `watch`: whether a person has opened a page with this request, and not from another website."""
    return (is_own_form(headers) or not is_foreign(headers)) and opens_page(method, headers)


def gets_script(method: str, headers: Headers, client: str | None) -> bool:
    """`page` in `watch`: whether the answer gets the script, if it turns out to be a page."""
    return 'sec-fetch-dest' in headers and is_opened(method, headers) and is_local(headers, client)


def is_asset(headers: Headers) -> bool:
    """Whether the browser asks for a part of a page: a script, a style, a picture."""
    return headers.get('sec-fetch-dest', 'empty') not in ('document', 'empty')


def is_of_other_page(headers: Headers, port: int | None) -> bool:
    """Whether a page asks for data that came from another server: its address has another port than this one. This only brings a hint.

    The start of `Referer` is read as an `Origin`, see `_page_of`. Node also says yes to a page with a name before an `@`, with another
    protocol than `http:` and `https:`, or with an address that no browser writes so. Here nothing is said about it."""
    start = re.match('[^/?#]*//[^/?#]*', headers.get('referer', ''))
    page = _page_of(start[0]) if start else None
    if page is None or port is None or headers.get('sec-fetch-mode') != 'cors' or headers.get('sec-fetch-dest') != 'empty':
        return False
    its_port = re.search(r':(\d+)\Z', page[1], re.A)
    return int(its_port[1] if its_port else _PORTS[page[0]]) != port


def origin_of(headers: Headers, scheme: str) -> str:
    """The origin of a page for reading its policy, and for nothing else: a server in front of the app may speak HTTPS with the browser.
    `scheme`: how this server was reached."""
    outside = re.match(f'[{SPACE}]*(https?)[{SPACE}]*(?:,|\\Z)', headers.get('x-forwarded-proto', ''), re.A | re.I)
    return f"{outside[1].lower() if outside else scheme}://{headers.get('host', '').lower()}"


def line_for(headers: Headers, client: str | None, port: int | None) -> tuple[bool, str, str] | None:
    """Why a page gets no script that was not opened at localhost: whether its name is the reason (if not, it is the address), that name,
    and where to open the page. None: nothing to say. The visitor has sent the name: the terminal gets nothing that is no name."""
    names, addresses = _way_of(headers, client)
    other = next((name for name in names if not is_local_name(name)), None)
    name = names[0] if other is None else other
    if not addresses[0] or not re.fullmatch(r'[\w.:\[\]-]+', name, re.A):
        return None
    # Another server on this machine may stand in front, with a port of its own. A container's port may have another number outside.
    its_port = re.search(r':(\d+)\Z', name, re.A)
    at = port if is_local_name(addresses[0]) else its_port and its_port[1]
    return other is not None, name if len(name) <= NAME_LENGTH else f'…{name[-NAME_LENGTH:]}', f'localhost:{at}' if at else 'localhost'


# What a page asks the tool: `answerOwn` in http.ts, and proof.ts

def is_own(path: str) -> bool:
    return path.startswith(OWN)


def is_api(method: str, path: str) -> bool:
    """Whether a page asks the collector something. `path` is without the query. WSGI and ASGI give it decoded, Node as it was sent: there
    `/__but-why/api/p%61ge` is no question, here it is the same one as `page`. It opens nothing, as it needs the same rights and the same key."""
    return method == 'POST' and re.fullmatch(r'/__but-why/api/[\w-]+', path, re.A) is not None


def may_enter(method: str, path: str, headers: Headers, client: str | None) -> bool:
    """Whether a request for a path of the tool gets more than a 403. A question also needs the key, see `has_page_key`."""
    is_from_page = headers.get('sec-fetch-site', 'same-origin') == 'same-origin'
    return is_local(headers, client) and not is_foreign(headers) and (is_from_page or not is_api(method, path))


def token_of(key: str) -> str:
    """The token of the collector with this key. Nobody can get from the token to the key."""
    return sha256(key.encode('utf-8', 'replace')).hexdigest()


def has_page_key(token: str, headers: Headers) -> bool:
    """Whether the key of this token is in the header, or in the cookie of a browser that a person has confirmed."""
    cookie = re.search(f'(?:^|;[{SPACE}]*)but-why=([\\da-f]+)', headers.get('cookie', ''), re.A)
    return any(compare_digest(token_of(key).encode(), token.encode('utf-8', 'replace')) for key in (headers.get('x-but-why-key', ''), cookie[1] if cookie else ''))


# Whether the script can be written into an answer, and where: http.ts

def _header_of(headers: Iterable[tuple[str, str]], name: str) -> str:
    """A header of an answer. Node writes one that was set more than once like this."""
    return ','.join(value for one, value in headers if one.lower() == name)


def is_html(headers: list[tuple[str, str]]) -> bool:
    return (re.match(r'text/html\b(?!.*utf-16)', _header_of(headers, 'content-type'), re.A | re.I) is not None
            and not re.match(f'[{SPACE}]*attachment', _header_of(headers, 'content-disposition'), re.A | re.I))


def is_page(headers: list[tuple[str, str]]) -> bool:
    """Whether the script can be written into the answer with these headers."""
    return is_html(headers) and _header_of(headers, 'content-encoding').lower() in ('', 'identity')


NEVER = 'never'                                              # what `place_in` says of a page in UTF-16

# What can stand before the first tag: white space, comments, the doctype. In bytes `re` knows ASCII only, but for JavaScript \xa0 is white space.
# A comment ends where HTML ends it: also with `--!>`, and `<!-->` and `<!--->` are whole ones.
_FILLER = re.compile(rb'(?:\xef\xbb\xbf|[\t\n\f\r ]|<!--(?:-?>|[\s\S]*?--!?>)|<(?!!--)[!?][^>]*>)*')
_HTML = re.compile(rb'''<html(?=[\s\xa0/>])(?:[^>"']|"[^"]*"|'[^']*')*>''', re.I)
_HEAD = re.compile(rb'''<head(?=[\s\xa0/>])(?:[^>"']|"[^"]*"|'[^']*')*>''', re.I)
_UNFINISHED = re.compile(rb'(?:\xef\xbb?|<(?:[!?].*|[a-z]{0,4}|(?:html|head)[\s\xa0/].*))?', re.I | re.S)


def place_in(start: bytes, complete: bool) -> int | str | None:
    """Where the script goes: behind `<head>`, or before the first tag of a page without one. None: too early to say.

    NEVER: the page has to stay as it is. It begins with the mark of UTF-16. A script in bytes of ASCII would be no text there, and in front
    of the mark it would take the page its encoding."""
    if start[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return NEVER
    if start in (b'\xff', b'\xfe') and not complete:
        return None
    def skip(pattern: re.Pattern[bytes], at: int) -> int:
        found = pattern.match(start, at)
        return found.end() if found else at
    first = skip(_FILLER, 0)
    following = skip(_FILLER, skip(_HTML, first))
    behind = skip(_HEAD, following)
    if behind > following:
        return behind
    return first if complete or not _UNFINISHED.fullmatch(start, following) else None
