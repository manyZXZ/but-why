// Parts of whole apps: a shop, orders, an admin table, a dashboard.
import React, { createContext, memo, useContext, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { load as api, show } from './page.jsx';

function useFetch(url) { const [state, setState] = useState({ data: null, loading: true, error: null }); useEffect(() => { let on = true; api(url).then((data) => on && setState({ data, loading: false, error: null })); return () => { on = false; }; }, [url]); return state; }
const Card = ({ title, children }) => <section className="card"><h2>{title}</h2>{children}</section>;
const Badge = ({ children, t }) => <span className="badge" data-t={t}>{children}</span>;
const Td = ({ children, ...rest }) => <td {...rest}>{children}</td>;
// todos with a counter
function Todos() { const [todos, setTodos] = useState([]); const [filter, setFilter] = useState('all'); useEffect(() => { api('/api/todos').then(setTodos); }, []); const left = todos.filter((t) => !t.done).length; const shown = todos.filter((t) => filter === 'all' || !t.done);
  return <Card title="Todos"><p><b data-t="left">{left}</b> left</p><ul>{shown.map((todo) => <li key={todo.id}><label>{todo.title}</label> <Badge t={'prio-' + todo.id}>{todo.minutes}</Badge></li>)}</ul><button onClick={() => setFilter('open')}>Open</button></Card>; }
// product grid and cart context
const CartContext = createContext(null);
function CartProvider({ children }) { const [items, setItems] = useState([]); useEffect(() => { api('/api/cart').then((c) => setItems(c.items)); }, []); const total = useMemo(() => items.reduce((s, i) => s + i.price * i.quantity, 0), [items]); const count = items.reduce((s, i) => s + i.quantity, 0); return <CartContext.Provider value={{ items, total, count, add: () => {} }}>{children}</CartContext.Provider>; }
const useCart = () => useContext(CartContext);
function ProductCard({ product }) { const { add } = useCart(); return <article><h3>{product.name}</h3><p data-t={'price-' + product.id}>${product.price.toFixed(2)}</p><small><span data-t={'stock-' + product.id}>{product.stock}</span> in stock</small><button onClick={() => add(product)}>Add</button></article>; }
function CartLine({ item }) { return <li>{item.name} x <span data-t={'qty-' + item.id}>{item.quantity}</span> = <b data-t={'line-' + item.id}>{(item.price * item.quantity).toFixed(2)}</b></li>; }
function CartSummary() { const { items, total, count } = useCart(); return <aside><span data-t="count">{count}</span> items <ul>{items.map((i) => <CartLine key={i.id} item={i} />)}</ul><strong data-t="total">{total.toFixed(2)}</strong></aside>; }
function Store() { const { data } = useFetch('/api/products'); return <CartProvider><div className="grid">{(data ?? []).map((p) => <ProductCard key={p.id} product={p} />)}</div><CartSummary /></CartProvider>; }
// orders joined with users in the browser
function OrdersTable() { const [orders, setOrders] = useState([]); const [users, setUsers] = useState([]); useEffect(() => { Promise.all([api('/api/orders'), api('/api/users')]).then(([o, u]) => { setOrders(o); setUsers(u); }); }, []); const userOf = (id) => users.find((u) => u.id === id);
  return <table><tbody>{orders.map((order) => { const user = userOf(order.userId); return <tr key={order.id}><Td>{order.id}</Td><Td data-t={'buyer-' + order.id}>{user?.coins}</Td><Td><Badge t={'status-' + order.id}>{order.status}</Badge></Td><Td data-t={'sum-' + order.id}>{order.total}</Td></tr>; })}</tbody></table>; }
// admin table, memo rows, search, sorting
const UserRow = memo(({ user, onToggle }) => <tr onClick={() => onToggle(user.id)}><td>{user.name}</td><td data-t={'coins-' + user.id}>{user.coins}</td></tr>);
function Users2() { const { data, loading } = useFetch('/api/users'); const [q, setQ] = useState(''); const [open, setOpen] = useState(null); const list = useMemo(() => (data ?? []).filter((u) => u.name.toLowerCase().includes(q)).sort((a, b) => b.name.localeCompare(a.name)), [data, q]); if (loading) return <p>...</p>; return <div><input value={q} onChange={(e) => setQ(e.target.value)} /><table><tbody>{list.map((u) => <UserRow key={u.id} user={u} onToggle={setOpen} />)}</tbody></table>{open}</div>; }
// dashboard with stat cards
const StatCard = ({ title, value, t }) => <div className="stat"><span>{title}</span><strong data-t={t}>{value}</strong></div>;
function Dashboard2() { const { data: stats } = useFetch('/api/stats'); const { data: user } = useFetch('/api/me'); const { data: orders } = useFetch('/api/orders'); if (!stats || !user || !orders) return null; return <div><h1>Hi {user.name}</h1><StatCard t="s-users" title="Users" value={stats.users} /><StatCard t="s-coins" title="Your coins" value={user.coins} /><StatCard t="s-orders" title="Orders" value={orders.length} /><StatCard t="s-last" title="Last order" value={orders[0].total} /></div>; }
// leaderboard with my own row marked
function PlayerRow({ player, rank, highlight }) { return <li className={highlight ? 'me' : ''}><i data-t={'rank-' + player.id}>{rank}</i> {player.name} <b data-t={'score-' + player.id}>{player.coins}</b></li>; }
function Leaders() { const { data: me } = useFetch('/api/me'); const { data: list } = useFetch('/api/users'); return <div>{me && <p>You have <b data-t="own">{me.coins}</b></p>}<ol>{(list ?? []).map((p, i) => <PlayerRow key={p.id} player={p} rank={i + 1} highlight={me?.id === p.id} />)}</ol></div>; }
// generic table
function Table({ data, columns }) { return <table><thead><tr>{columns.map((c) => <th key={c.key}>{c.header}</th>)}</tr></thead><tbody>{data.map((row, i) => <tr key={i}>{columns.map((c) => <td key={c.key} data-t={`cell-${row.id}-${c.key}`}>{c.format ? c.format(row[c.key]) : row[c.key]}</td>)}</tr>)}</tbody></table>; }
function AdminTable() { const { data } = useFetch('/api/users'); return <Card title="Users"><Table data={data ?? []} columns={[{ key: 'name', header: 'Name' }, { key: 'coins', header: 'Coins' }]} /></Card>; }
// list plus details chosen by id
function MasterDetail() { const { data: users } = useFetch('/api/users'); const [selectedId, setSelectedId] = useState(2); const selected = users?.find((u) => u.id === selectedId); return <div><ul>{users?.map((u) => <li key={u.id} onClick={() => setSelectedId(u.id)}>{u.name}</li>)}</ul>{selected && <Card title={selected.name}><p>Coins: <b data-t="detail">{selected.coins}</b></p></Card>}</div>; }
// the same with the signed-in user in the component
function MasterMe() { const { data: me } = useFetch('/api/me'); const { data: users } = useFetch('/api/users'); const [selectedId] = useState(2); const selected = users?.find((u) => u.id === selectedId); if (!me || !selected) return null; return <div><header>{me.name}</header><p>Selected: <b data-t="chosen">{selected.coins}</b></p><p>You: <b data-t="self">{me.coins}</b></p></div>; }
// grouped
function Grouped() { const { data } = useFetch('/api/products'); const groups = Object.entries((data ?? []).reduce((g, p) => { (g[p.category] ??= []).push(p); return g; }, {})); return <div>{groups.map(([name, list]) => <section key={name}><h3>{name} (<i data-t={'n-' + name}>{list.length}</i>)</h3>{list.map((p) => <p key={p.id}>{p.name}: <b data-t={'g-' + p.id}>{p.stock}</b></p>)}</section>)}</div>; }
// component that loads and returns a bare text
function Coins({ id }) { const { data } = useFetch('/api/users/' + id); return data ? data.coins : null; }
function TeamList() { const { data: me } = useFetch('/api/me'); const { data: team } = useFetch('/api/team'); return <ul title={me?.name}>{(team ?? []).map((m, i) => <li key={i}>{m.title} <b data-t={'bare-' + m.userId}><Coins id={m.userId} /></b></li>)}</ul>; }
// reducer, ref, and a store
const store2 = { v: { user: null }, all: new Set(), set(p) { store2.v = { ...store2.v, ...p }; store2.all.forEach((f) => f()); } }; const useStore = (pick) => useSyncExternalStore((f) => { store2.all.add(f); return () => store2.all.delete(f); }, () => pick(store2.v));
function Balance2() { const user = useStore((s) => s.user); const renders = useRef(20); return <p>Balance <b data-t="store-coins">{user?.coins}</b><i hidden>{renders.current}</i></p>; }
function Points() { const coins = useStore((s) => s.user?.coins); return <p>Points <b data-t="store-bare">{coins}</b></p>; }
function StoreApp() { useEffect(() => { api('/api/me').then((user) => store2.set({ user })); }, []); return <div><Balance2 /><Points /></div>; }
function Inventory() { const [state, dispatch] = useReducer((s, a) => (a.type === 'load' ? { ...s, items: a.items, status: 'ready' } : s), { items: [], status: 'idle', page: 1 }); useEffect(() => { api('/api/products').then((items) => dispatch({ type: 'load', items })); }, []); return <div><p data-t="status">{state.status}</p>{state.items.slice(0, 2).map((it) => <div key={`product-${it.id}`}><b data-t={'inv-' + it.id}>{it.stock}</b></div>)}</div>; }
// a row that shows the author loaded with the comment, and the like count
function CommentItem({ comment }) { const [liked] = useState(false); return <div><b data-t={'who-' + comment.id}>{comment.author.name}</b><p>{comment.text}</p><i data-t={'likes-' + comment.id}>{comment.likes + (liked ? 1 : 0)}</i></div>; }
function Thread() { const { data } = useFetch('/api/comments'); return <Card title="Comments">{(data ?? []).map((c) => <CommentItem key={c.id} comment={c} />)}</Card>; }
const PAGES = { Todos, Store, OrdersTable, Users2, Dashboard2, Leaders, AdminTable, MasterDetail, MasterMe, Grouped, TeamList, StoreApp, Inventory, Thread };
show(PAGES);
