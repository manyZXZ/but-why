// One page per rule. In each, a second record carries the same number as the one that is asked about.
import React, { createContext, Fragment, useCallback, useContext, useDeferredValue, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { load, show } from './page.jsx';

const users = [{ id: 'u1', name: 'Ada', coins: 20 }, { id: 'u2', name: 'Bo', coins: 20 }], me = users[0];
const Me = createContext(null);

function Inline() {
  const [list] = useState(users);
  return <ul>{list.map((user) => <li key={user.id}>{user.name}: <b data-t={user.id}>{user.coins}</b></li>)}</ul>;
}
function Row({ user }) {
  return <li>{user.name}: <b data-t={user.id}>{user.coins}</b></li>;
}
function Rows() {
  const [list] = useState(users);
  return <ul>{list.map((user) => <Row key={user.id} user={user} />)}</ul>;
}

function Layout({ children }) {
  const [user] = useState(me);
  return <main title={user.name}>{children}</main>;
}
function InLayout() {
  const [list] = useState(users);
  return <Layout><ul>{list.map((user) => <li key={user.id}><b data-t={user.id}>{user.coins}</b></li>)}</ul></Layout>;
}

function PlainRow({ id, coins }) {
  const user = useContext(Me);
  return <li title={user.name}><b data-t={id}>{coins}</b></li>;
}
function WithContext() {
  const [list] = useState(users);
  return <Me.Provider value={me}><ul>{list.map((user) => <PlainRow key={user.id} coins={user.coins} id={user.id} />)}</ul></Me.Provider>;
}
function Badge({ children }) {
  const user = useContext(Me);
  return <i title={user.name} data-t="badge">{children}</i>;
}
const AsChild = () => <Me.Provider value={me}><Badge>{users[1].coins}</Badge></Me.Provider>;

const short = (number, language = 'en') => new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(number);
/** Numbers written as 57.3K. The likes of a post begin with the same digits. */
function Shortened() {
  const [posts] = useState(window.data);
  return <div>
    <ul>{posts.map((post) => <li key={post.id}>{post.title}: <b data-t={post.id}>{short(post.views)} views</b> <i data-t={`likes ${post.id}`}>{post.likes}</i></li>)}</ul>
    <p data-t="turkish">{short(posts[1].views, 'tr')}</p><p data-t="written">More than 57.3K people read this</p><p>{posts.length}<i data-t="total">/57</i></p>
  </div>;
}
const LoneNumber = () => { const [views, setViews] = useState(null); useEffect(() => { load('/api/post').then((post) => setViews(post.views)); }, []); return <p>Seen <b data-t="lone">{views && short(views)}</b></p>; };

const Closed = ({ children }) => <section><h3>Closed</h3>{children}</section>;
/** Rows without a name of their own: what stands before them is another row. */
const Unlabelled = () => <main>
  <Closed><ul>{['Painting', 'Inventory', 'Holiday'].map((reason, i) => <li key={i}><i>2027-01-0{i + 1}</i>: <b data-t={reason}>{reason}</b></li>)}</ul></Closed>
  <Closed><div>{['Rain', 'Snow'].map((reason) => <div key={reason} data-t={reason}>{reason}</div>)}</div></Closed>
  <Closed><p>{['Frost', 'Storm'].map((reason) => <Fragment key={reason}><b data-t={reason}>{reason}</b>, </Fragment>)}</p></Closed>
  <dl>{[['Level', 7], ['Coins', 20]].map(([name, value]) => <Fragment key={name}><dt>{name}</dt><dd data-t={name}>{value}</dd></Fragment>)}</dl>
  <dl>{[['Wins', 3], ['Losses', 4]].flatMap(([name, value]) => [<dt key={name}>{name}</dt>, <dd key={`${name} value`} data-t={name}>{value}</dd>])}</dl>
  <div>{[['Ada', 5], ['Bo', 6]].map((row) => <Fragment key={row[0]}>{row.map((cell, i) => <span key={i} data-t={`${row[0]} ${i}`}>{cell}</span>)}</Fragment>)}</div>
</main>;

const Plain = ({ children }) => <b data-t="own">{children}</b>;
/** A column can have the name of React's own prop. */
function Rooms() {
  const [rooms] = useState(window.data), [parts] = useState([{ id: 'p1', children: <i data-t="element">8</i> }, { id: 'p2', children: [9, <i key="mark">!</i>] }]);
  return <div>
    <ul>{rooms.map((room) => <li key={room.id}>{room.guest}: <b data-t={room.id}>{room.children}</b></li>)}</ul>
    <Plain level={7}>{7}</Plain>{parts[0].children}<u data-t="mixed">{parts[1].children}</u>
  </div>;
}

function Card({ id, coins }) {
  return <li>order {id}: <b data-t={id}>{coins}</b></li>;
}
function Orders() {
  const [orders] = useState([{ id: 'u1', user: users[1] }]);
  return <ul>{orders.map((order) => <Card key={order.id} id={order.id} coins={order.user.coins} />)}</ul>;
}

const Coins = ({ user }) => user.coins;
function BareText() {
  const [list] = useState(users), [mine] = useState(me);
  return <ul title={mine.name}>{list.map((user, i) => <li key={i}><b data-t={user.id}><Coins user={user} /></b></li>)}</ul>;
}
const Consumer = () => <Me.Provider value={me}><b data-t="mine"><Me.Consumer>{(user) => user.coins}</Me.Consumer></b></Me.Provider>;

function IndexKeys() {
  const [list] = useState(users);
  return <ul>{list.map((user, i) => <li key={i}><b data-t={user.id}>{user.coins}</b></li>)}</ul>;
}
function SameNumbers() {
  const [orders] = useState([{ id: 1, total: 5 }, { id: 2, total: 7 }]);
  const [people] = useState([{ id: 1, coins: 20 }, { id: 2, coins: 20 }, { id: 3, coins: 20 }]);
  return <ul title={orders.length}>{people.map((user) => <li key={user.id}><b data-t={user.id}>{user.coins}</b></li>)}</ul>;
}
function Nested() {
  const [orders] = useState([{ id: 1, lines: [{ id: 2, quantity: 12 }] }, { id: 2, lines: [{ id: 1, quantity: 12 }] }]);
  return <div>{orders.map((order) => <ul key={order.id}>{order.lines.map((line) => <li key={line.id}><b data-t={`${order.id}-${line.id}`}>{line.quantity}</b></li>)}</ul>)}</div>;
}

// Each of these numbers is also the coins of some user, and nothing but the one thing in its name makes it a rival.
function Length() {
  const [list] = useState([{ id: 'u1', coins: 3 }, { id: 'u2', coins: 50 }, { id: 'u3', coins: 60 }]);
  return <div><b data-t="length">{list.length}</b><b data-t="other">{list[1].coins}</b></div>;
}
function Page() {
  const [list] = useState([{ id: 'u1', coins: 5 }, { id: 'u2', coins: 50 }]), [page] = useState(5);
  return <div><b data-t="page">{page}</b><b data-t="other">{list[1].coins}</b></div>;
}
function Numbered() {
  const [list] = useState([7, 8, 3, 1, 4].map((coins, i) => ({ id: `u${i + 1}`, coins })));
  return <ol>{list.map((user, i) => <li key={user.id}><i data-t={`from-0-${user.id}`}>{i}</i> <i data-t={`from-1-${user.id}`}>{i + 1}</i> <b data-t={user.id}>{user.coins}</b></li>)}</ol>;
}
function Basket() {
  const [cart] = useState({ items: [{ id: 1, price: 30, quantity: 1, sum: 30 }, { id: 2, price: 12, quantity: 3, sum: 36 }] });
  return <ul>{cart.items.map((item) => <li key={item.id}><b data-t={`sum-${item.id}`}>{item.sum}</b></li>)}</ul>;
}
function Sizes() {
  const [user] = useState(me);
  return <p title={user.name}>{[10, 20, 50].map((size) => <button key={size} data-t={size}>{size}</button>)}</p>;
}
// The number stands in a state or a context of its own. A component further out holds an object with the same number.
const Step = createContext(1);
function Quantity() {
  const [quantity] = useState(1);
  return <b data-t="quantity">{quantity}</b>;
}
const StepSize = () => <b data-t="step">{useContext(Step)}</b>;
const Digits = ({ value }) => <i data-t="digits">{value}</i>;
function Rating() {
  const [rating] = useState(1);
  return <Digits value={rating} />;
}
function Product() {
  const [product] = useState({ id: 'p1', name: 'Mug', price: 90, stock: 1 });
  return <div title={product.name}><Quantity /><StepSize /><Rating /><b data-t="price">{product.price}</b><b data-t="stock">{product.stock}</b></div>;
}
function OwnBalance() {
  const [user] = useState(me);
  return <b data-t="mine">{user.coins}</b>;
}

const PRICE = 20;
function Buttons() {
  const [user] = useState(me);
  return <p title={user.name}>
    <button data-t="written">20 coins pack</button> <button data-t="number">{PRICE} coins pack</button> <b data-t="string">{'20'}</b> <b data-t="value">{user.coins}</b>
    <span data-t="beside">{'20'} for all</span> <Fragment>{'20'}<i data-t="words">20 or 50</i></Fragment>
  </p>;
}

function Sentences() {
  const [days] = useState(30);
  return <div>
    <p>Price per seat: <b>€12.50</b></p>
    <p data-t="due">Payment due within 30 days.</p> <p data-t="turkish">Ödeme 30 gün içinde yapılmalı.</p> <p data-t="made">{`You have ${days} coins`}</p>
    <p data-t="unit">30 coins</p> <p data-t="alone">30</p> <p data-t="name">Price per seat 30</p> <p data-t="short">Level 30 reached</p> <p data-t="money">Free shipping over €30 for you</p>
    <p>You have <b data-t="own">{days}</b> coins left</p>
  </div>;
}

function Shop() {
  const [user, setUser] = useState({ id: 'u1', coins: 50 });
  const [prices] = useState([{ id: 'p1', coins: 40 }, { id: 'p2', coins: 30 }, { id: 'p3', coins: 20 }]);
  return <div title={prices.length}><b data-t="coins">{user.coins}</b><button onClick={() => setUser({ ...user, coins: user.coins - 10 })}>Buy</button></div>;
}

function Doubled({ user }) {
  return <b data-t="doubled">{user.coins * 2}</b>;
}
function Stops() {
  const [list] = useState([{ id: 'u1', coins: 20 }, { id: 'u2', coins: 40 }]);
  return <p title={list[1].id}><Doubled user={list[0]} /></p>;
}
const Passed = ({ coins, left }) => (left ? <Passed coins={coins} left={left - 1} /> : <b data-t="coins">{coins}</b>);
function Far() {
  const [user] = useState(me);
  return <Passed coins={user.coins} left={14} />;
}
function Near() {
  const [user] = useState(me);
  return <Passed coins={user.coins} left={10} />;
}

class Wallet extends React.Component {
  state = { user: me };
  render() {
    return <b data-t="mine">{this.state.user.coins}</b>;
  }
}
function Hooks() {
  const seen = useRef(users[1]);
  useEffect(() => { seen.current ??= null; }, [users[1]]);
  return <b data-t="ref">{seen.current.coins}</b>;
}

/** React keeps a memo as a list of two: its value, and the list of what it depends on. */
function Memo() {
  const [user] = useState({ id: 'u1', name: 'Ada', level: 2, lives: 3 }), title = useMemo(() => user.name.toUpperCase(), [user, user.level, user.lives]), say = useCallback(() => title, [title]);
  return <p title={title} onClick={say}><b data-t="level">{user.level}</b> <b data-t="lives">{user.lives}</b></p>;
}
const Later = () => <ul>{useDeferredValue(users).map((user) => <li key={user.id}><b data-t={`later ${user.id}`}>{user.coins}</b></li>)}</ul>;
function MemoRows() {
  const rows = useMemo(() => users.map((user) => ({ ...user, label: user.name })), []), sum = useMemo(() => ({ id: 's1', total: 40 }));
  return <div><b data-t="total">{sum.total}</b><ul>{rows.map((row) => <li key={row.id}>{row.label} <b data-t={row.id}>{row.coins}</b></li>)}</ul><Later /></div>;
}
function Post() {
  const [post] = useState({ id: 'p1', views: 20, title: 't'.repeat(200), body: 'b'.repeat(201) });
  return <article><h1>{post.title}</h1><p data-t="body">{post.body}</p><b data-t="views">{post.views}</b></article>;
}
/** The frame of a payment page: it is of another origin, so every look into its window throws. */
const Signed = ({ opened, session }) => <b data-t="mine">{opened && session.user.coins}</b>;
function Popup() {
  const [opened, setOpened] = useState(null), [session, setSession] = useState(null), last = useRef(null);
  const loaded = ({ target: { contentWindow } }) => { setOpened(last.current = contentWindow); setSession({ opened: contentWindow, user: me }); };
  return <div><iframe src="http://pay.localhost/" onLoad={loaded} />{session && <Signed opened={opened} session={session} />}</div>;
}

// What must not be touched: Next.js reports every look into `params`, a getter may do anything.
window.touched = [];
const touchy = (what, target = Promise.resolve({ id: 'u2', coins: 20 })) => new Proxy(target, {
  get(of, name) { window.touched.push(`${what}.${String(name)}`); return Reflect.get(of, name); },
  ownKeys(of) { window.touched.push(`keys of ${what}`); return Reflect.ownKeys(of); },
  getOwnPropertyDescriptor(of, name) { window.touched.push(`field ${String(name)} of ${what}`); return Reflect.getOwnPropertyDescriptor(of, name); },
});
class Model { id = 'u2'; coins = 20; }
const params = touchy('params'), lazy = { id: 'u2', get coins() { window.touched.push('getter'); return 20; } };
function Touchy({ params, lazy, model, link, user }) {
  return <p title={[params, lazy, model, link].length}><b data-t="mine">{user.coins}</b></p>;
}
const Untouched = () => <Touchy key="one" params={params} lazy={lazy} model={new Model()} link={<a href="/" data-coins={20}>20</a>} user={me} />;

function Kinds() {
  const [row] = useState({ id: 12n, at: new Date(Date.UTC(2026, 11, 27, 9)), big: 9007199254740993n, note: 'x'.repeat(2001), bad: new Date(NaN), none: null, list: [1], ok: true });
  return <p><b data-t="big">{String(row.big)}</b><b data-t="at">{row.at.toISOString()}</b><b data-t="ok">{String(row.ok)}</b></p>;
}
const guild = { _id: 'g1', name: 'Bot', settings: { prefix: '44', welcome: { text: '55' } }, items: [{ _id: 'i1', count: 41 }, { _id: 'i2', count: 42 }], logs: [{ text: '66' }] };
function Warning({ item }) { return <b data-t={item._id}>{item.count}</b>; }
function InGuild() {
  const [data] = useState({ guild });
  return <div><b data-t="prefix">{data.guild.settings.prefix}</b><b data-t="text">{data.guild.settings.welcome.text}</b><b data-t="log">{data.guild.logs[0].text}</b>{data.guild.items.map((item) => <Warning key={item._id} item={item} />)}</div>;
}
function Holes() {
  const [list] = useState(() => Object.assign([me], { 4_000_000_000: users[1] }));
  return <b data-t="mine">{list[0].coins}</b>;
}
function Keyed() {
  const [user] = useState(me);
  return <section key="outer">{[0].map((at) => <div key={at}>{['a', 'b'].map((name) => <p key={name}><b data-t={name}>{user.coins}</b></p>)}</div>)}</section>;
}

function Many() {
  const [rows] = useState(() => Array.from({ length: 100_001 }, (_, i) => ({ id: i, coins: i % 50 ? 0 : 20 })));
  return <b data-t="many">{rows[50].coins}</b>;
}
function Deep() {
  const nest = (inner, depth) => (depth ? { inner: nest(inner, depth - 1) } : inner);
  const [near] = useState(nest({ id: 'near', coins: 20, gems: 7 }, 5)), [far] = useState(nest({ id: 'far', coins: 20, gems: 8 }, 6));
  return <p title={far.inner && ''}><b data-t="coins">{near.inner.inner.inner.inner.inner.coins}</b><b data-t="gems">{near.inner.inner.inner.inner.inner.gems}</b></p>;
}

const withXhr = (address) => new Promise((resolve) => {
  const request = new XMLHttpRequest();
  request.open('GET', address);
  request.responseType = 'json';
  request.onload = () => resolve(request.response);
  request.send();
});
/** Two components ask the same address for different users and keep only the number. The list of requests is that of the page script. */
function Asked({ address, init, name }) {
  const [coins, setCoins] = useState(null);
  useEffect(() => { (init?.xhr ? withXhr(address) : fetch(address, init).then((answer) => answer.json())).then((data) => setCoins((data.data?.user ?? data).coins)); }, []);
  return <p>Coins <b data-t={name}>{coins}</b></p>;
}
const AskedTwice = () => <div>{window.data.map(([address, init], i) => <Asked key={`ask ${i}`} name={`ask ${i}`} address={address} init={init} />)}</div>;
function Whole({ address, name }) {
  const [user, setUser] = useState(null);
  useEffect(() => { fetch(address).then((answer) => answer.json()).then(setUser); }, []);
  return <p>Coins <b data-t={name}>{user?.coins}</b></p>;
}
const AskedWhole = () => <div>{window.data.map(([address], i) => <Whole key={`ask ${i}`} name={`ask ${i}`} address={address} />)}</div>;

// Where does the value live? The order was pending when the page loaded it. A click on "shipped" changes the state, the old answer stays.
function useOrder() {
  const [order, setOrder] = useState(null);
  useEffect(() => { load('/api/order').then(setOrder); }, []);
  return [order, (change) => setOrder({ ...order, ...change })];
}
const STATUSES = ['pending', 'shipped', 'delivered'];
function StatusMap() {
  const [order, change] = useOrder();
  return order && <p>{STATUSES.map((status) => <button key={status} data-t={status} onClick={() => change({ status })}>{status}</button>)}</p>;
}
function StatusPlain() {
  const [order, change] = useOrder();
  return order && <p><button data-t="pending" onClick={() => change({ status: 'pending' })}>pending</button><button data-t="shipped" onClick={() => change({ status: 'shipped' })}>shipped</button></p>;
}
const StatusButton = ({ status, onClick }) => <button data-t={status} onClick={onClick}>{status}</button>;
function StatusProps() {
  const [order, change] = useOrder();
  return order && <p><StatusButton status="pending" onClick={() => change({ status: 'pending' })} /><StatusButton status="shipped" onClick={() => change({ status: 'shipped' })} /></p>;
}
function StatusMemo() {
  const [order, change] = useOrder(), options = useMemo(() => STATUSES.map((status) => ({ status })), []), first = useRef('pending');
  return order && <p>{options.map(({ status }) => <StatusButton key={status} status={status} onClick={() => change({ status })} />)}<i data-t="ref">{first.current}</i></p>;
}
function Stars() {
  const [order, change] = useOrder();
  return order && <p>{[1, 2, 3, 4, 5].map((n) => <button key={n} data-t={`star-${n}`} onClick={() => change({ rating: n })}>{n}</button>)}</p>;
}

function Fetched() {
  const [coins, setCoins] = useState(null);
  useEffect(() => { load('/api/me').then((data) => setCoins(data.coins)); }, []);
  return <b data-t="mine">{coins}</b>;
}
const Leaf = ({ user }) => <b data-t="mine">{user.coins}</b>, Middle = ({ user }) => <p><Leaf user={user} /></p>;
function Down() {
  const [user] = useState(me);
  return <Middle user={user} />;
}
const store = { state: { user: me, coins: 20 }, get: () => store.state, subscribe: () => () => {} };
const useStore = (select) => useSyncExternalStore(store.subscribe, () => select(store.get()));
function Stores() {
  const coins = useStore((state) => state.coins), user = useStore((state) => state.user), [reduced] = useReducer((state) => state, { coins: 20 });
  return <p title={reduced.coins}><b data-t="bare">{coins}</b><b data-t="object">{user.coins}</b></p>;
}
const Tag = ({ name }) => <i data-t={name}>{name}</i>, TagList = ({ names }) => <p>{names.map((name) => <Tag key={name} name={name} />)}</p>;
function Tags() {
  const [names] = useState(['red', 'blue']);
  return <TagList names={names} />;
}
const FixedTags = () => <TagList names={['red', 'blue']} />;
const Handed20 = ({ coins }) => <b data-t="handed">{coins}</b>;
const FromServer = () => <Handed20 coins={20} />;
// Like the Pages Router of Next.js: the data of the page comes with the props the whole app is rendered with.
const PageApp = ({ Component, pageProps }) => <Component {...pageProps} />;
const PageWithProps = ({ coins, user }) => <p><b data-t="bare">{coins}</b><b data-t="object">{user.coins}</b><Handed20 coins={user.coins} /><i data-t="constant">pending</i></p>;
const Around = ({ children }) => <main>{children}</main>;
const Given = <Fragment><Around>{false}<PageApp Component={PageWithProps} pageProps={{ coins: 20, user: me }} /></Around></Fragment>;
// Like the table of a router: no component made this element either, but its prop is written in the code.
const route = <Handed20 coins={20} />;
const Route = () => route;

/** A list long enough to be walked on its own. Every row gets it twice. */
function Handed() {
  const [rows] = useState(() => Array.from({ length: 60 }, (_, i) => ({ id: `u${i}`, coins: i ? 100 + i % 30 : 60 })));
  return <div><i data-t="length">{rows.length}</i><ul>{rows.map((row) => <BigRow key={row.id} at={row.id} row={row} rows={rows} store={{ ready: true, data: { rows } }} />)}</ul></div>;
}

// For test/speed. The page shows 300 of 10,000 rows, as a virtual list does, and the answer holds them all.
function Big() {
  const [rows] = useState(window.data.rows);
  return <table><tbody>{rows.slice(-300).map((row, i) => <tr key={window.data.keys === 'index' ? i : row.id}><td>{row.name}</td><td>{row.plan}</td><td data-t={i}>{row.coins}</td></tr>)}</tbody></table>;
}
const BigGroup = () => <section key="7"><Big /></section>;
function BigRow({ row, at }) {
  return <li>{row.name} <b data-t={at}>{row.coins}</b></li>;
}
/** Every row also gets the whole list, as in <Todo todo={todo} todos={todos} />, once as it is and once inside an object. */
function BigRows() {
  const [rows] = useState(window.data.rows);
  return <ul>{rows.slice(-300).map((row, i) => <BigRow key={row.id} at={i} row={row} rows={rows} store={{ ready: true, data: { rows } }} />)}</ul>;
}

const Pages = { AskedTwice, AskedWhole, Memo, MemoRows, Post, Popup, Inline, Rows, InLayout, WithContext, AsChild, Rooms, Shortened, LoneNumber, Unlabelled, Orders, BareText, Consumer, IndexKeys, SameNumbers, Nested, Length, Page, Numbered, Basket, Sizes, Product, OwnBalance, Buttons, Sentences, Shop, Stops, Far, Near,
  Wallet, Hooks, StatusMap, StatusPlain, StatusProps, StatusMemo, Stars, Fetched, Down, Stores, Tags, FixedTags, FromServer, Given, Route, Untouched, Kinds, InGuild, Holes, Keyed, Many, Deep, Handed, Big, BigGroup, BigRows };
show(Pages);
