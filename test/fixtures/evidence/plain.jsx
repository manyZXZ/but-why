// Small pages: counts, page numbers, sums and constants next to values from the database.
import React, { useEffect, useState } from 'react';
import { load as get, show } from './page.jsx';

function Cart() { // one state object, as fetched
  const [cart, setCart] = useState(null);
  useEffect(() => { get('/api/cart').then(setCart); }, []);
  if (!cart) return null;
  return <div><h1>Cart</h1><table><tbody>{cart.items.map((i) => <tr key={i.id}><td>{i.name}</td><td data-t="price">{i.price}</td><td>{i.quantity}</td><td data-t="line">{i.lineTotal}</td></tr>)}</tbody></table>
    <p>Total: <b data-t="total">{cart.total}</b></p></div>;
}
function Users() { // list, count and pagination in one component
  const [users, setUsers] = useState([]); const [page, setPage] = useState(1);
  useEffect(() => { get('/api/users').then(setUsers); }, []);
  if (!users.length) return null;
  return <div><h2><span data-t="count">{users.length}</span> users</h2><table><tbody>{users.map((u) => <tr key={u.id}><td>{u.name}</td><td data-t={'coins-' + u.id}>{u.coins}</td></tr>)}</tbody></table>
    <nav>{[1, 2, 3].map((p) => <button key={p} data-t={'page-' + p} onClick={() => setPage(p)}>{p}</button>)}</nav></div>;
}
function Header() { const [coins, setCoins] = useState(null); useEffect(() => { get('/api/coins').then((d) => setCoins(d.coins)); }, []); return <header>Coins: <b data-t="mine">{coins}</b></header>; }
function Board() { const [rows, setRows] = useState([]); useEffect(() => { get('/api/leaderboard').then(setRows); }, []); return <ol>{rows.map((r) => <li key={r.id}>{r.name}: <span data-t={'board-' + r.id}>{r.coins}</span></li>)}</ol>; }
function Home() { return <div><Header /><Board /></div>; }
function Orders() { // integer ids, rows keyed by order, value belongs to the user
  const [orders, setOrders] = useState([]); useEffect(() => { get('/api/orders').then(setOrders); }, []);
  return <table><tbody>{orders.map((o) => <tr key={o.id}><td>{o.total}</td><td>{o.user.name}</td><td data-t={'points-' + o.id}>{o.user.points}</td></tr>)}</tbody></table>;
}
function Stat({ label, value }) { return <div><span>{label}</span><b data-t="stat">{value}</b></div>; }
function Card({ children }) { return <section className="card">{children}</section>; }
function Profile() { const [me, setMe] = useState(null); useEffect(() => { get('/api/me').then(setMe); }, []); if (!me) return null;
  return <div><h1 data-t="name">{me.name}</h1><Stat label="Coins" value={me.coins} /><Card><i data-t="wrapped">{me.coins}</i></Card><button><span data-t="static">{PRICE}</span> coins pack</button><button><span data-t="literal">20</span> coins pack</button><button data-t="inline">20</button><em data-t="formatted">{me.coins.toLocaleString('en')}</em></div>; }
const PRICE = 20;
function Product({ product }) { return <li>{product.name} <b data-t="cents">{'$' + (product.priceCents / 100).toFixed(2)}</b></li>; }
function Shop() { const [me, setMe] = useState(null); const [list, setList] = useState([]); useEffect(() => { get('/api/me').then(setMe); get('/api/products').then(setList); }, []); if (!me) return null;
  return <div><p>Hello {me.name}</p><ul>{list.map((p) => <Product key={p.id} product={p} />)}</ul></div>; }
function Wallet() { const [me, setMe] = useState(null); useEffect(() => { get('/api/wallet').then(setMe); }, []); if (!me) return null; return <p>Coins: <b data-t="merged">{me.coins}</b></p>; }
function Calendar({ days }) { return <div>{days.map((d) => <Day key={d} day={d} />)}</div>; }
function Day({ day }) { return <i data-t={'day-' + day}>{day}</i>; }
function Booking() { const [me, setMe] = useState(null); useEffect(() => { get('/api/me').then(setMe); }, []); if (!me) return null; return <div><p>{me.name}: <b data-t="me">{me.coins}</b></p><Calendar days={Array.from({ length: 28 }, (_, i) => i + 1)} /></div>; }

function StatPage() { const [coins, setCoins] = useState(null); useEffect(() => { get('/api/me').then((d) => setCoins(d.coins)); }, []); return coins === null ? null : <Stat label="Coins" value={coins} />; }
function IndexList() { const [items, setItems] = useState([]); useEffect(() => { get('/api/items').then(setItems); }, []); return <ul>{[...items].sort((a, b) => a.name.localeCompare(b.name)).map((x, i) => <li key={i}>{x.name} <b data-t={'q-' + x.id}>{x.stock}</b></li>)}</ul>; }
function Detail() { const [items, setItems] = useState([]); const [sel] = useState(7); useEffect(() => { get('/api/items').then(setItems); }, []); const it = items.find((x) => x.id === sel); return it ? <p>Stock: <b data-t="detail">{it.stock}</b></p> : null; }
const Ctx = React.createContext(null); function Balance() { const { user } = React.useContext(Ctx); return <b data-t="ctx">{user.coins}</b>; }
function CtxPage() { const [user, setUser] = useState(null); useEffect(() => { get('/api/me').then(setUser); }, []); return user && <Ctx.Provider value={{ user }}><main><section><Balance /></section></main></Ctx.Provider>; }
function Dash() { const [me, setMe] = useState(null); const [users, setUsers] = useState([]); const [notes] = useState([]); const [page] = useState(2); useEffect(() => { get('/api/me').then(setMe); get('/api/users').then(setUsers); }, []); if (!me || !users.length) return null;
  return <div><p>You have <b data-t="notes">{notes.length}</b> messages</p><p><b data-t="members">{users.length}</b> members, page <b data-t="pageno">{page}</b></p><p>Coins <b data-t="coins">{me.coins}</b>, points <b data-t="points">{me.points}</b>, wins <b data-t="wins">{me.wins}</b></p></div>; }
function Rank() { const [rows, setRows] = useState([]); useEffect(() => { get('/api/rank').then(setRows); }, []); return <ol>{rows.map((r, i) => <li key={r.id}><i data-t={'no-' + r.id}>{i + 1}</i> {r.name} <b data-t={'score-' + r.id}>{r.score}</b></li>)}</ol>; }
function OrderLines() { const [lines, setLines] = useState([]); useEffect(() => { get('/api/lines').then(setLines); }, []); return <ul>{lines.map((l) => <li key={l.id}>{l.name} <b data-t={'qty-' + l.id}>{l.quantity}</b></li>)}</ul>; }
const useStore = () => React.useSyncExternalStore(() => () => {}, () => window.store ??= structuredClone(window.data['/api/me'])); function StorePage() { const me = useStore(); return <b data-t="store">{me.coins}</b>; }
const use = (url, first) => { const [v, set] = useState(first); useEffect(() => { get(url).then(set); }, []); return v; };
function DataTable({ columns, rows }) { return <table><tbody>{rows.map((r) => <tr key={r.id}>{columns.map((c) => <td key={c.key} data-t={c.key + '-' + r.id}>{c.render ? c.render(r) : r[c.key]}</td>)}</tr>)}</tbody></table>; }
function F1() { const rows = use('/api/users', []); return <DataTable rows={rows} columns={[{ key: 'name' }, { key: 'coins' }]} />; }
function F2() { const rows = use('/api/users', []); return <ul>{rows.map((u) => <li key={'user-' + u.id}>{u.name} <b data-t={'pk-' + u.id}>{u.coins}</b></li>)}</ul>; }
const Row3 = React.memo(function Row3({ user }) { return <li>{user.name} <b data-t={'map-' + user.id}>{user.coins}</b></li>; });
function F3() { const [st, set] = useState({ byId: {}, ids: [] }); useEffect(() => { get('/api/users').then((l) => set({ byId: Object.fromEntries(l.map((u) => [u.id, u])), ids: l.map((u) => u.id) })); }, []); return <ul>{st.ids.map((id) => <Row3 key={id} user={st.byId[id]} />)}</ul>; }
function F4() { const orders = use('/api/orders', []); return <div>{orders.map((o) => <section key={o.id}><h3>#{o.id}</h3><ul>{o.items.map((i) => <li key={i.id}>{i.name} <b data-t={'n-' + o.id + '-' + i.id}>{i.price}</b></li>)}</ul></section>)}</div>; }
function F6() { const order = use('/api/order', null); if (!order) return null; return <div>{['pending', 'paid', 'shipped'].map((x) => <span key={x} data-t={'step-' + x}>{x}</span>)} <b data-t="status">{order.status}</b></div>; }
const Price = React.forwardRef(function Price({ value }, ref) { return <b ref={ref} data-t="fr">{value}</b>; });
function F8() { const p = use('/api/product', null); return p && <main><Price value={p.price} /></main>; }
function F9() { const list = use('/api/cart', []); return <ul>{list.map((i) => <li key={i.id}>{i.name} <b data-t={'sum-' + i.id}>{i.price * i.quantity}</b></li>)}</ul>; }
function F13() { const d = use('/api/product', null); if (!d) return null; return <div><h1>{d.name}</h1><b data-t="main">{d.price}</b><ul>{d.related.map((r) => <li key={r.id}>{r.name} <i data-t={'rel-' + r.id}>{r.price}</i></li>)}</ul></div>; }
function F16() { const d = use('/api/dash', null); if (!d) return null; return <div><p data-t="mine2">{d.me.coins}</p><ul>{Object.entries(d.totals).map(([k, v]) => <li key={k}>{k}: <b data-t={'tot-' + k}>{v}</b></li>)}</ul></div>; }
function F17() { const d = use('/api/dash', null); if (!d) return null; const avg = Math.round(d.list.reduce((a, x) => a + x.coins, 0) / d.list.length); return <div><p>Average <b data-t="avg">{avg}</b></p><ul>{d.list.map((x) => <li key={x.id}><b data-t={'l-' + x.id}>{x.coins}</b></li>)}</ul></div>; }
const PAGES = { F1, F2, F3, F4, F6, F8, F9, F13, F16, F17, CtxPage, Dash, Rank, OrderLines, StorePage, StatPage, IndexList, Detail, Cart, Users, Home, Orders, Profile, Shop, Wallet, Booking };
show(PAGES);
