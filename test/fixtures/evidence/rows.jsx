// Rows that know more than one user, or carry the id of another table.
import React, { createContext, forwardRef, memo, useContext, useEffect, useReducer, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { load as get, show } from './page.jsx';

const useGet = (url, empty) => { const [d, set] = useState(empty); useEffect(() => { get(url).then(set); }, [url]); return d; };
const Shell = ({ children }) => { const me = useGet('/api/me', null); return <div><header>{me?.name}</header><main>{children}</main></div>; };
// 1 own balance repeated inside every row
function Gift() { const me = useGet('/api/me', null); const users = useGet('/api/users', []); if (!me) return null; return <ul>{users.map((u) => <li key={u.id}>{u.name}: <b data-t={'c-' + u.id}>{u.coins}</b> <small>you have <i data-t={'mine-' + u.id}>{me.coins}</i></small></li>)}</ul>; }
// 2 sorted list with index keys, ids are small numbers
function SortedIndex() { const items = useGet('/api/items', []); return <ul>{[...items].sort((a, b) => a.name.localeCompare(b.name)).map((it, i) => <li key={i}>{it.name} <b data-t={'s-' + it.id}>{it.stock}</b></li>)}</ul>; }
// 3 memo and forwardRef rows
const MemoRow = memo(function MemoRow({ user }) { return <li>{user.name} <b data-t={'m-' + user.id}>{user.coins}</b></li>; });
const RefRow = forwardRef(function RefRow({ user }, ref) { return <li ref={ref}>{user.name} <b data-t={'r-' + user.id}>{user.coins}</b></li>; });
function Wrapped() { const users = useGet('/api/users', []); return <Shell><ul>{users.map((u) => <MemoRow key={u.id} user={u} />)}</ul><ul>{users.map((u) => <RefRow key={u.id} user={u} />)}</ul></Shell>; }
// 4 class component
class Classy extends React.Component { state = { users: [], me: null }; componentDidMount() { get('/api/users').then((users) => this.setState({ users })); get('/api/me').then((me) => this.setState({ me })); } render() { return <div><p data-t="k-mine">{this.state.me?.coins}</p>{this.state.users.map((u) => <p key={u.id} data-t={'k-' + u.id}>{u.coins}</p>)}</div>; } }
// 5 normalised state
const reduce = (s, a) => ({ byId: Object.fromEntries(a.map((u) => [u.id, u])), order: a.map((u) => u.id) });
function Normal() { const [s, put] = useReducer(reduce, { byId: {}, order: [] }); useEffect(() => { get('/api/users').then(put); }, []); return <ul>{s.order.map((id) => <li key={id}><b data-t={'n-' + id}>{s.byId[id].coins}</b></li>)}</ul>; }
// 6 a small display component for money, once for a row and once for the sum
const Money = ({ value, t }) => <span data-t={t}>{value}</span>;
function Basket() { const items = useGet('/api/basket', []); const total = items.reduce((s, i) => s + i.price * i.quantity, 0); return items.length ? <div><ul>{items.map((i) => <li key={i.id}>{i.name} <Money t={'price-' + i.id} value={i.price} /></li>)}</ul><p>Total <Money t="sum" value={total} /></p></div> : null; }
// 7 a table component with column definitions
const cols = [{ id: 'name', render: (r) => r.name }, { id: 'coins', render: (r) => r.coins }];
function DataTable({ rows, columns }) { return <table><tbody>{rows.map((r) => <tr key={r.id}>{columns.map((c) => <td key={c.id} data-t={`${r.id}-${c.id}`}>{c.render(r)}</td>)}</tr>)}</tbody></table>; }
function Admin() { const users = useGet('/api/users', []); return <Shell><DataTable rows={users} columns={cols} /></Shell>; }
// 8 nested lists, ids of the two tables overlap
function Orders2() { const orders = useGet('/api/orders', []); return <div>{orders.map((o) => <section key={o.id}><h3>{o.no}</h3>{o.lines.map((l) => <p key={l.id}><b data-t={`l-${l.id}`}>{l.quantity}</b></p>)}</section>)}</div>; }
// 9 a comment and its author as nested object
function Comments() { const me = useGet('/api/me', null); const list = useGet('/api/comments', []); return <ul title={me?.name}>{list.map((c) => <li key={c.id}>{c.body} <b data-t={'a-' + c.id}>{c.author.coins}</b></li>)}</ul>; }
// 10 flat join: the row has the comment's id and the author's value
function Flat() { const me = useGet('/api/me', null); const list = useGet('/api/flat', []); return <ul title={me?.name}>{list.map((c) => <li key={c.id}>{c.body} <b data-t={'f-' + c.id}>{c.coins}</b></li>)}</ul>; }
// 11 a dialog in a portal for the selected user
function Picker() { const users = useGet('/api/users', []); const [sel, setSel] = useState(null); useEffect(() => { if (users.length) setSel(users[1]); }, [users]); return <div><ul>{users.map((u) => <li key={u.id}>{u.name}</li>)}</ul>{sel && createPortal(<div role="dialog"><b data-t="modal">{sel.coins}</b></div>, document.body)}</div>; }
// 12 the selected one by id
function ById() { const users = useGet('/api/users', []); const [id] = useState('u2'); const sel = users.find((u) => u.id === id); return sel ? <p><b data-t="found">{sel.coins}</b></p> : null; }
// 13 compare: the row knows the other user and me
function Versus({ row, me }) { return <li>{row.name} <b data-t={'their-' + row.id}>{row.coins}</b> against your <i data-t={'your-' + row.id}>{me.coins}</i></li>; }
function Rivals() { const me = useGet('/api/me', null); const users = useGet('/api/users', []); return me ? <ul>{users.filter((u) => u.id !== me.id).map((u) => <Versus key={u.id} row={u} me={me} />)}</ul> : null; }
// 14 friendship ids as keys, user from a map
function Friends() { const users = useGet('/api/users', []); const fr = useGet('/api/friends', []); const by = Object.fromEntries(users.map((u) => [u.id, u])); return users.length ? <ul>{fr.map((f) => <li key={f.id}><b data-t={'fr-' + f.id}>{by[f.friendId].coins}</b></li>)}</ul> : null; }
// 15 store with a selector that returns only the number
const store = { s: null, all: new Set(), on(f) { store.all.add(f); return () => store.all.delete(f); } };
function Cell({ id }) { const coins = useSyncExternalStore(store.on, () => store.s?.find((u) => u.id === id)?.coins); return <b data-t={'sel-' + id}>{coins}</b>; }
function Selector() { useEffect(() => { get('/api/users').then((u) => { store.s = u; for (const f of store.all) f(); }); }, []); return <ul>{['u1', 'u2'].map((id) => <li key={id}><Cell id={id} /></li>)}</ul>; }
// 16 seconds left next to the balance, a fixed price next to it
const PRICE = 20;
function Shop2() { const me = useGet('/api/me', null); const [left] = useState(20); return me ? <div><p data-t="bal">{me.coins}</p><p>closes in <i data-t="left">{left}</i> s</p><button>Buy for <u data-t="fix">{PRICE}</u></button></div> : null; }
// 17 rows from context, children written by the page
const Team = createContext([]);
function Slot({ children }) { const team = useContext(Team); return <div title={String(team.length)}>{children}</div>; }
function TeamPage() { const users = useGet('/api/users', []); return <Team.Provider value={users}>{users.map((u) => <Slot key={u.id}><b data-t={'t-' + u.id}>{u.coins}</b></Slot>)}</Team.Provider>; }
// 18 generic list with a render function, name keys
function List({ items, render, by }) { return <ul>{items.map((x) => <li key={x[by]}>{render(x)}</li>)}</ul>; }
function Generic() { const users = useGet('/api/users', []); return <Shell><List by="name" items={users} render={(u) => <b data-t={'g-' + u.id}>{u.coins}</b>} /></Shell>; }
// 19 the row shows how many lines it has, and a field with the same number
function Counts() { const orders = useGet('/api/orders3', []); return <ul>{orders.map((o) => <li key={o.id}>no <b data-t={'no-' + o.id}>{o.no}</b>, <i data-t={'len-' + o.id}>{o.lines.length}</i> lines</li>)}</ul>; }
// 20 props with the id of another table
function Card2({ id, coins }) { return <li>order {id}: <b data-t={'p-' + id}>{coins}</b></li>; }
function OrderCards() { const me = useGet('/api/me', null); const list = useGet('/api/orders4', []); return <ul title={me?.name}>{list.map((o) => <Card2 key={o.id} id={o.id} coins={o.user.coins} />)}</ul>; }
const PAGES = { Gift, SortedIndex, Wrapped, Classy, Normal, Basket, Admin, Orders2, Comments, Flat, Picker, ById, Rivals, Friends, Selector, Shop2, TeamPage, Generic, Counts, OrderCards };
show(PAGES);
