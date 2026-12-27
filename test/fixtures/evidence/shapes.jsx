// Ways to draw a list and the signed-in user, 25 of them. In each, another row shows the same number.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import React from 'react';
import { createContext, useContext, useEffect, useState } from 'react';
import { load, show } from './page.jsx';

const useJson = (url, empty) => { const [data, setData] = useState(empty); useEffect(() => { load(url).then(setData); }, [url]); return data; };
// 1. a layout that knows the signed-in user and wraps the page
function Layout({ children }) { const me = useJson('/api/me?id=u1', null); return <div><header>Coins: <span data-t="mine">{me?.coins}</span></header><main>{children}</main></div>; }
function LayoutCase() { const users = useJson('/api/users', []); return <Layout><ul>{users.map((u) => <li key={u.id}>{u.name}: <span data-t={`row-${u.id}`}>{u.coins}</span></li>)}</ul></Layout>; }
// 2. the same with a context provider
const Me = createContext(null);
function MyCoins() { return <span data-t="mine">{useContext(Me)?.coins}</span>; }
function ProviderCase() { const me = useJson('/api/me?id=u1', null); const users = useJson('/api/users', []); return <Me.Provider value={me}><MyCoins /><ul>{users.map((u) => <li key={u.id}><span data-t={`row-${u.id}`}>{u.coins}</span></li>)}</ul></Me.Provider>; }
// 3. 100 rows drawn inline, two of them show the same value
function LongCase() { const rows = useJson('/api/rows?n=100', []); return <ul>{rows.map((r) => <li key={r.id}><span data-t={`row-${r.id}`}>{r.coins}</span></li>)}</ul>; }
// 4. a table with a column map
const columns = ['name', 'coins'];
function TableCase() { const users = useJson('/api/users', []); return <table><tbody>{users.map((u) => <tr key={u.id}>{columns.map((c) => <td key={c} data-t={`row-${u.id}${c === 'coins' ? '' : '-' + c}`}>{u[c]}</td>)}</tr>)}</tbody></table>; }
// 5. signed-in user known only through context, 14 components deep
function Deep({ n }) { return n ? <Deep n={n - 1} /> : <MyCoins />; }
function DeepCase() { const me = useJson('/api/me?id=u1', null); return <Me.Provider value={me}><Deep n={14} /></Me.Provider>; }
const cases = { layout: LayoutCase, provider: ProviderCase, long: LongCase, table: TableCase, deep: DeepCase };
// variants of 1 to 3 without usable keys, and common shapes
function LayoutIndexCase() { const users = useJson('/api/users', []); return <Layout><ul>{users.map((u, i) => <li key={i}>{u.name}: <span data-t={`row-${u.id}`}>{u.coins}</span></li>)}</ul></Layout>; }
function Row({ user }) { return <li>{user.name}: <span data-t={`row-${user.id}`}>{user.coins}</span></li>; }
function RowCase() { const users = useJson('/api/users', []); return <Layout><ul>{users.map((u, i) => <Row key={i} user={u} />)}</ul></Layout>; }
function Badge({ id, children }) { return <b><i data-t={`row-${id}`}>{children}</i></b>; }
function BadgeCase() { const users = useJson('/api/users', []); return <Layout>{users.map((u) => <Badge key={u.id} id={u.id}>{u.coins}</Badge>)}</Layout>; }
function BadgeRow({ user }) { return <Badge id={user.id}>{user.coins}</Badge>; }
function BadgeRowCase() { const users = useJson('/api/users', []); return <Layout>{users.map((u, i) => <BadgeRow key={i} user={u} />)}</Layout>; }
function Load({ url, children }) { const data = useJson(url, null); return data ? children(data) : null; }
function RenderPropCase() { return <Layout><Load url="/api/users">{(users) => users.map((u, i) => <span key={i} data-t={`row-${u.id}`}>{u.coins}</span>)}</Load></Layout>; }
Object.assign(cases, { 'layout-index': LayoutIndexCase, 'row-index': RowCase, badge: BadgeCase, 'badge-row': BadgeRowCase, 'render-prop': RenderPropCase });
// the row reads the signed-in user from context, its own props are plain values
const AuthNow = React.createContext(null);
function AuthRow({ name, coins, testid }) { const me = React.useContext(AuthNow); return <li>{name}{me?.id === 'nobody' ? '*' : ''}: <span data-t={testid}>{coins}</span></li>; }
function AuthRowCase() { const me = useJson('/api/me?id=u1', null); const users = useJson('/api/users', []); return <AuthNow.Provider value={me}><ul>{users.map((u) => <AuthRow key={u.id} name={u.name} coins={u.coins} testid={`row-${u.id}`} />)}</ul></AuthNow.Provider>; }
// the key belongs to another table: order "u1" of user u2
function OrderRow({ order }) { return <li>order {order.id}: <span data-t={`row-${order.user.id}`}>{order.user.coins}</span></li>; }
function OrderCase() { const users = useJson('/api/users', []); const orders = users.length ? [{ id: 'u1', user: users.find((u) => u.id === 'u2') }] : []; return <ul>{orders.map((o) => <OrderRow key={o.id} order={o} />)}</ul>; }
Object.assign(cases, { 'auth-row': AuthRowCase, order: OrderCase });
function AuthIndexCase() { const me = useJson('/api/me?id=u1', null); const users = useJson('/api/users', []); return <AuthNow.Provider value={me}><ul>{users.map((u, i) => <AuthRow key={i} name={u.name} coins={u.coins} testid={`row-${u.id}`} />)}</ul></AuthNow.Provider>; }
function DrillRow({ name, coins, me, testid }) { return <li>{name}{me?.id === 'nobody' ? '*' : ''}: <span data-t={testid}>{coins}</span></li>; }
function DrillCase() { const me = useJson('/api/me?id=u1', null); const users = useJson('/api/users', []); return <ul>{users.map((u, i) => <DrillRow key={i} me={me} name={u.name} coins={u.coins} testid={`row-${u.id}`} />)}</ul>; }
function PlainOrder({ no, coins, testid }) { return <li>order {no}: <span data-t={testid}>{coins}</span></li>; }
function OrderPlainCase() { const users = useJson('/api/users', []); const orders = [{ id: 'u1', userId: 'u2', total: 5 }]; return users.length ? <ul>{orders.map((o) => <PlainOrder key={o.id} no={o.id} coins={users.find((u) => u.id === o.userId).coins} testid="row-u2" />)}</ul> : null; }
// the list is in no prop and no state, like the data of a server component
let hidden = [];
const HiddenList = ({ byIndex }) => <ul>{hidden.map((u, i) => <AuthRow key={byIndex ? i : u.id} name={u.name} coins={u.coins} testid={`row-${u.id}`} />)}</ul>;
function HiddenCase({ byIndex = false }) { const me = useJson('/api/me?id=u1', null); const [ready, setReady] = useState(false); useEffect(() => { load('/api/users').then((u) => { hidden = u; setReady(true); }); }, []); return <AuthNow.Provider value={me}>{ready ? <HiddenList byIndex={byIndex} /> : null}</AuthNow.Provider>; }
const HiddenIndexCase = () => <HiddenCase byIndex />;
// a list that React cannot explain, inside a layout that knows the user
const HiddenPlain = () => <ul>{hidden.map((u) => <li key={u.id}><span data-t={`row-${u.id}`}>{u.coins}</span></li>)}</ul>;
function HiddenLayoutCase() { const [ready, setReady] = useState(false); useEffect(() => { load('/api/users').then((u) => { hidden = u; setReady(true); }); }, []); return <Layout>{ready ? <HiddenPlain /> : null}</Layout>; }
// the signed-in user's own value in the header, another user has the same
function HeaderCase() { return <LayoutCase />; }
// the signed-in user from an external store
const store = { me: null, all: new Set(), set(v) { store.me = v; for (const f of store.all) f(); }, on(f) { store.all.add(f); return () => store.all.delete(f); } };
function StoreRow({ coins, testid }) { const me = React.useSyncExternalStore(store.on, () => store.me); return <li>{me?.id === 'nobody' ? '*' : ''}<span data-t={testid}>{coins}</span></li>; }
function StoreCase() { const users = useJson('/api/users', []); useEffect(() => { load('/api/me?id=u1').then(store.set); }, []); return <ul>{users.map((u, i) => <StoreRow key={i} coins={u.coins} testid={`row-${u.id}`} />)}</ul>; }
// spread props
function SpreadRow({ id, name, coins }) { return <li>{name}: <span data-t={`row-${id}`}>{coins}</span></li>; }
function SpreadCase() { const users = useJson('/api/users', []); return <ul>{users.map((u, i) => <SpreadRow key={i} {...u} />)}</ul>; }
// a plain prop that happens to equal the value; the parent has another user selected
function SizedHeader({ size }) { const me = useJson('/api/me?id=u1', null); return <header style={{ padding: size }}><span data-t="mine">{me?.coins}</span></header>; }
function SizedCase() { const [selected] = useState({ id: 'u2', name: 'Bo', coins: 20 }); return <div title={selected.name}><SizedHeader size={20} /></div>; }
Object.assign(cases, { 'auth-index': AuthIndexCase, 'drill-index': DrillCase, 'order-plain': OrderPlainCase, hidden: HiddenCase, 'hidden-index': HiddenIndexCase, 'hidden-layout': HiddenLayoutCase, header: HeaderCase, 'store-index': StoreCase, 'spread-index': SpreadCase, sized: SizedCase });
const client = new QueryClient();
function QueryList() { const { data } = useQuery({ queryKey: ['users'], queryFn: () => load('/api/users') }); return <ul>{(data ?? []).map((u) => <li key={u.id}><span data-t={`row-${u.id}`}>{u.coins}</span></li>)}</ul>; }
function QueryCase() { return <QueryClientProvider client={client}><Layout><QueryList /></Layout></QueryClientProvider>; }
Object.assign(cases, { query: QueryCase });
// a join in the browser: orders and users both in state, the order's id equals another user's id
function OrderJoinCase() { const users = useJson('/api/users', []); const [orders] = useState([{ id: 'u1', userId: 'u2', total: 5 }]); return users.length ? <ul>{orders.map((o) => <PlainOrder key={o.id} no={o.id} coins={users.find((u) => u.id === o.userId).coins} testid="row-u2" />)}</ul> : null; }
// the same without a component of its own for the row
function OrderInlineCase() { const users = useJson('/api/users', []); const [orders] = useState([{ id: 'u1', userId: 'u2', total: 5 }]); return users.length ? <ul>{orders.map((o) => <li key={o.id}><span data-t="row-u2">{users.find((u) => u.id === o.userId).coins}</span></li>)}</ul> : null; }
Object.assign(cases, { 'order-join': OrderJoinCase, 'order-inline': OrderInlineCase });
show(cases);
