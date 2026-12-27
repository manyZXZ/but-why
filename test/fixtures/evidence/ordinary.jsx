// Ordinary pages, written after the rule was fixed.
import React, { useEffect, useState, useMemo, useReducer } from 'react';
import { load as get, show } from './page.jsx';

const use = (url, first) => { const [v, set] = useState(first); useEffect(() => { get(url).then(set); }, []); return v; };
// H1 shop page: header with own balance, product grid through two components, footer count
function Money({ amount }) { return <span className="money" data-t={'m-' + amount.tag}>{amount.value}</span>; }
function ProductCard({ product, onBuy }) { return <article><h3>{product.name}</h3><b data-t={'price-' + product.id}>{product.price}</b><small data-t={'stock-' + product.id}>{product.stock}</small><button onClick={onBuy}>Buy</button></article>; }
function Grid({ children }) { return <section>{children}</section>; }
function H1() { const me = use('/api/me', null); const list = use('/api/products', []); const [cart, setCart] = useState([]); if (!me) return null; return <div><header>Balance <b data-t="balance">{me.coins}</b></header><Grid>{list.map((p) => <ProductCard key={p.id} product={p} onBuy={() => setCart([...cart, p])} />)}</Grid><footer><i data-t="shown">{list.length}</i> products, <i data-t="incart">{cart.length}</i> in cart</footer></div>; }
// H2 reducer state, nested by id, filtered list
const red = (s, a) => ({ ...s, ...a }); function H2() { const [s, d] = useReducer(red, { users: [], q: '' }); useEffect(() => { get('/api/users').then((users) => d({ users })); }, []); const rows = useMemo(() => s.users.filter((u) => u.coins > 10), [s.users]); return <ul>{rows.map((u) => <li key={u.id}><b data-t={'f-' + u.id}>{u.coins}</b></li>)}</ul>; }
// H3 rows as objects with plain props and an id prop
function UserRow({ id, coins, rank }) { return <tr><td data-t={'rank-' + id}>{rank}</td><td data-t={'uc-' + id}>{coins}</td></tr>; }
function H3() { const users = use('/api/users', []); return <table><tbody>{users.map((u, i) => <UserRow key={u.id} id={u.id} rank={i + 1} coins={u.coins} />)}</tbody></table>; }
// H4 detail page: comments of a post, author names, like count
function Comment({ c }) { return <li><b data-t={'who-' + c.id}>{c.author.name}</b>: <span data-t={'body-' + c.id}>{c.body}</span></li>; }
function H4() { const post = use('/api/post', null); if (!post) return null; return <article><h1 data-t="title">{post.title}</h1><p>by <i data-t="by">{post.author.name}</i>, <b data-t="likes">{post.likes}</b> likes, <b data-t="ncom">{post.comments.length}</b> comments</p><ul>{post.comments.map((c) => <Comment key={c.id} c={c} />)}</ul></article>; }
// H5 percentage bar and derived numbers
function Bar({ percent }) { return <div style={{ width: percent + '%' }}><span data-t="pct">{percent}</span></div>; }
function H5() { const g = use('/api/goal', null); if (!g) return null; return <div><Bar percent={Math.round(g.saved / g.target * 100)} /><p><b data-t="saved">{g.saved}</b> of <b data-t="target">{g.target}</b>, left <b data-t="left">{g.target - g.saved}</b></p></div>; }
// H6 tabs + select options with fixed numbers, page size
function H6() { const list = use('/api/products', []); const [size] = useState(10); return <div>{[5, 10, 20].map((n) => <button key={n} data-t={'size-' + n}>{n}</button>)}<p data-t="cur">{size}</p>{list.slice(0, size).map((p) => <p key={p.id}><b data-t={'hp-' + p.id}>{p.price}</b></p>)}</div>; }
// H7 class component and memo
class Wallet extends React.Component { state = { w: null }; componentDidMount() { get('/api/wallet').then((w) => this.setState({ w })); } render() { return this.state.w && <p data-t="cls">{this.state.w.balance}</p>; } }
const H7 = () => <Wallet />;
// H8 selected row next to the list
function H8() { const users = use('/api/users', []); const [sel] = useState('u3'); const user = users.find((u) => u.id === sel); return <div><ul>{users.map((u) => <li key={u.id}>{u.name}</li>)}</ul>{user && <aside><b data-t="sel">{user.coins}</b></aside>}</div>; }
// H9 context with user object, value handed to a generic component
const Auth = React.createContext(null); const Badge = ({ n }) => <sup data-t="badge">{n}</sup>;
function Bell() { const { unread } = React.useContext(Auth); return <Badge n={unread} />; }
function H9() { const me = use('/api/me', null); return me && <Auth.Provider value={me}><Bell /></Auth.Provider>; }
// H10 a transactions table: value equals the balance of the user
function H10() { const me = use('/api/me', null); const tx = use('/api/tx', []); if (!me) return null; return <div><b data-t="mybal">{me.coins}</b><table><tbody>{tx.map((t) => <tr key={t.id}><td data-t={'amt-' + t.id}>{t.amount}</td></tr>)}</tbody></table></div>; }
const PAGES = { H1, H2, H3, H4, H5, H6, H7, H8, H9, H10 };
show(PAGES);
