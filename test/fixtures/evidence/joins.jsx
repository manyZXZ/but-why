// Boards, invoices, bookings and other pages that bring two tables together.
import React, { createContext, useContext, useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { load as api, show } from './page.jsx';

const useApi = (url, start = null) => { const [v, set] = useState(start); useEffect(() => { api(url).then(set); }, [url]); return v; };
// data from the server page as props
function UsersClient({ initialUsers, currentUser }) { const [users] = useState(initialUsers); return <div><p>Balance: <b data-t="bal">{currentUser.coins}</b></p><ul>{users.map((user) => <li key={user.id}><span>{user.name}</span><span data-t={'uc-' + user.id}>{user.coins}</span>{user.id === currentUser.id && <em>you</em>}</li>)}</ul></div>; }
function ServerProps() { const u = useApi('/api/users'); const m = useApi('/api/me'); return u && m ? <UsersClient initialUsers={u} currentUser={m} /> : null; }
// board
function Task({ task }) { return <div className="task">{task.title}<span data-t={'pt-' + task.id}>{task.points}</span></div>; }
function Board() { const cols = useApi('/api/columns', []); const tasks = useApi('/api/tasks', []); return <div className="board">{cols.map((col) => { const mine = tasks.filter((t) => t.columnId === col.id); return <div key={col.id}><h3>{col.title} <small data-t={'cnt-' + col.id}>{mine.length}</small> of <i data-t={'lim-' + col.id}>{col.limit}</i></h3>{mine.map((t) => <Task key={t.id} task={t} />)}</div>; })}</div>; }
function BoardInline() { const cols = useApi('/api/columns', []); const tasks = useApi('/api/tasks', []); return <div>{cols.map((col) => <div key={col.id}>{tasks.filter((t) => t.columnId === col.id).map((t) => <p key={t.id}>{t.title} <b data-t={'pi-' + t.id}>{t.points}</b></p>)}</div>)}</div>; }
// invoice with index keys
function Invoice() { const inv = useApi('/api/invoice'); if (!inv) return null; return <div><h1 data-t="no">{inv.number}</h1><table><tbody>{inv.lines.map((line, index) => <tr key={index}><td>{line.name}</td><td data-t={'q-' + line.id}>{line.quantity}</td><td data-t={'p-' + line.id}>{line.price}</td></tr>)}</tbody></table><p>Total <b data-t="tot">{inv.total}</b></p></div>; }
// matrix of rooms and slots
function Matrix() { const rooms = useApi('/api/rooms', []); const slots = useApi('/api/slots', []); const bookings = useApi('/api/bookings', []); return <table><tbody>{rooms.map((r) => <tr key={r.id}><th>{r.name}</th>{slots.map((s) => { const b = bookings.find((x) => x.roomId === r.id && x.slotId === s.id); return <td key={s.id} data-t={`m-${r.id}-${s.id}`}>{b ? b.people : '-'}</td>; })}</tr>)}</tbody></table>; }
// product page
function ProductPage() { const product = useApi('/api/product'); const reviews = useApi('/api/reviews', []); if (!product) return null; const avg = reviews.length ? reviews.reduce((s, r) => s + r.points, 0) / reviews.length : 0; return <main><h1>{product.name}</h1><p data-t="pp">{product.price}</p><p>Stock <span data-t="ps">{product.stock}</span></p><p>Rating <span data-t="avg">{avg}</span></p><ul>{reviews.map((r) => <li key={r.id}><span data-t={'rv-' + r.id}>{r.points}</span> {r.text}</li>)}</ul></main>; }
// two users in one item
function Transfers() { const list = useApi('/api/transfers', []); return <ul>{list.map((t) => <li key={t.id}><b data-t={'from-' + t.id}>{t.from.coins}</b> to <b data-t={'to-' + t.id}>{t.to.coins}</b>: <i data-t={'amt-' + t.id}>{t.amount}</i></li>)}</ul>; }
// teams with players, spread props
function Chip({ name, score }) { return <span className="chip">{name} <b data-t={'ch-' + name}>{score}</b></span>; }
function Teams() { const teams = useApi('/api/teams', []); return <div>{teams.map((team) => <section key={team.id}><h3>{team.name} <i data-t={'tm-' + team.id}>{team.score}</i></h3>{team.players.map((p) => <Chip key={p.id} {...p} />)}</section>)}</div>; }
// user from a context hook in header and list
const Auth = createContext(null); const useUser = () => useContext(Auth).user;
function Header2() { const user = useUser(); return <header>{user.name} <b data-t="head">{user.coins}</b></header>; }
function Gifts() { const user = useUser(); const friends = useApi('/api/users', []); return <div>{friends.filter((f) => f.id !== user.id).map((f) => <div key={f.id}>{f.name} has <b data-t={'gf-' + f.id}>{f.coins}</b> <button disabled={user.coins < 5}>Gift</button></div>)}</div>; }
function AppAuth() { const [user, setUser] = useState(null); useEffect(() => { api('/api/me').then(setUser); }, []); return user ? <Auth.Provider value={{ user, setUser }}><Header2 /><Gifts /></Auth.Provider> : null; }
// react-query, single and infinite
const qc = new QueryClient(); const Wrap = ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
function Me2() { const { data } = useQuery({ queryKey: ['me'], queryFn: () => api('/api/me') }); return <p>Coins <b data-t="qme">{data?.coins}</b></p>; }
function Feed() { const q = useInfiniteQuery({ queryKey: ['feed'], queryFn: () => api('/api/feed'), initialPageParam: 0, getNextPageParam: () => undefined }); const posts = q.data?.pages.flatMap((p) => p.items) ?? []; return <div>{posts.map((post) => <article key={post.id}><h4>{post.title}</h4><span data-t={'lk-' + post.id}>{post.likes}</span></article>)}</div>; }
function QueryApp() { return <Wrap><Me2 /><Feed /></Wrap>; }
// settings by key, notifications with a counter
function Settings() { const s = useApi('/api/settings', []); return <dl>{s.map((x) => <div key={x.key}><dt>{x.key}</dt><dd data-t={'st-' + x.key}>{x.value}</dd></div>)}</dl>; }
function Bell() { const list = useApi('/api/notes', []); const me = useApi('/api/me'); const [open, setOpen] = useState(true); const unread = list.filter((n) => !n.read).length; return <div><button onClick={() => setOpen(!open)}>Bell <b data-t="unread">{unread}</b></button><span data-t="mycoins">{me?.coins}</span>{open && list.map((n) => <p key={n.id}>{n.text} <i data-t={'nt-' + n.id}>{n.minutes}</i></p>)}</div>; }
const PAGES = { ServerProps, Board, BoardInline, Invoice, Matrix, ProductPage, Transfers, Teams, AppAuth, QueryApp, Settings, Bell };
show(PAGES);
