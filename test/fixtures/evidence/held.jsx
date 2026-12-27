// Every page is asked after a click that changed order 12, 14 or the review. `data-now`: what the page says by then.
import React, { createContext, useContext, useEffect, useState } from 'react';
import { show } from './page.jsx';

const call = async (address, body) => (await fetch(address, body && { method: 'PUT', body: JSON.stringify(body) })).json();
const ship = (id) => call(`/api/orders/${id}`, { status: 'shipped' });
const STATUSES = ['pending', 'shipped', 'delivered'];
function useOrders() {
  const [orders, setOrders] = useState([]);
  useEffect(() => { call('/api/orders').then(setOrders); }, []);
  return [orders, async (id) => { const order = await ship(id); setOrders((all) => all.map((one) => (one.id === id ? order : one))); }];
}
const statusOf = (orders, id) => orders.find((order) => order.id === id)?.status;

// ---- Healthy: the text is written in the code or is the filter, and the page holds the new value.
function Tabs() {
  const [orders, change] = useOrders(), [tab, setTab] = useState('pending');
  return <main data-now={statusOf(orders, 12)}><nav>{['all', 'pending', 'shipped'].map((name) => <button key={name} data-t={`tab-${name}`} onClick={() => setTab(name)}>{name}</button>)}</nav>
    <ul>{orders.filter(({ status }) => tab === 'all' || status === tab).map((order) => <li key={order.id}>#{order.id} {order.customer}</li>)}</ul><button data-t="act" onClick={() => change(12)}>Ship</button></main>;
}
function Select() {
  const [orders, change] = useOrders(), [filter] = useState('pending');
  return <main data-now={statusOf(orders, 12)}><h2 data-t="heading">{filter}</h2><p>{orders.filter(({ status }) => status === filter).length} orders</p><button data-t="act" onClick={() => change(12)}>Ship</button></main>;
}
/** The first value of the state is data of the server, as everywhere in Next.js. */
function OrderView({ initial }) {
  const [order, setOrder] = useState(initial), move = async () => setOrder(await ship(12));
  return <main data-now={order.status}><b data-t="now">{order.status}</b>{STATUSES.map((status) => <button key={status} data-t={`map-${status}`} onClick={move}>{status}</button>)}<button data-t="act" onClick={move}>Next</button></main>;
}
function OrderButtons({ initial }) {
  const [status, setStatus] = useState(initial.status), move = async () => setStatus((await ship(12)).status);
  return <main data-now={status}><b data-t="now">{status}</b><button data-t="written" onClick={move}>pending</button><button data-t="act" onClick={move}>shipped</button></main>;
}
function Form({ order }) {
  const [draft, setDraft] = useState(order);
  return <form data-now={draft.status}><b data-t="now">{draft.status}</b>{STATUSES.map((status) => <label key={status}><span data-t={`map-${status}`}>{status}</span></label>)}<button type="button" data-t="act" onClick={async () => setDraft(await ship(12))}>Next</button></form>;
}
function Parent() {
  const [order, setOrder] = useState(null);
  useEffect(() => { call('/api/orders/12').then(setOrder); }, []);
  return order && <Form order={order} />;
}
function Rating({ initial }) {
  const [review, setReview] = useState(initial), rate = async () => setReview(await call('/api/reviews/7', { rating: 40 }));
  return <main data-now={review.rating}><b data-t="now">{review.rating}</b>{[10, 20, 30, 40].map((n) => <button key={n} data-t={`n-${n}`} onClick={rate}>{n}</button>)}<button data-t="act" onClick={rate}>40</button></main>;
}

// ---- Stale: somebody else shipped order 12, or the page forgot one of its copies. The new value stands somewhere else on the page.
function List() {
  const [orders, change] = useOrders();
  return <ul data-now={statusOf(orders, 14)}>{orders.map((order) => <li key={order.id}>{order.customer} <b data-t={`row-${order.id}`}>{order.status}</b></li>)}<button data-t="act" onClick={() => change(14)}>Ship 14</button></ul>;
}
function ListByPlace() {
  const [orders, change] = useOrders();
  return <ul data-now={statusOf(orders, 14)}>{orders.map((order, i) => <li key={i}><b data-t={`row-${order.id}`}>{order.status}</b></li>)}<button data-t="act" onClick={() => change(14)}>Ship 14</button></ul>;
}
/** The first rows came from the server, so the props have the old value of order 14 for ever. */
function Board({ initial }) {
  const [orders, setOrders] = useState(initial);
  return <ul data-now={statusOf(orders, 14)}>{orders.map((order) => <li key={order.id}>{order.customer} <b data-t={`row-${order.id}`}>{order.status}</b></li>)}
    <button data-t="act" onClick={async () => { const order = await ship(14); setOrders((all) => all.map((one) => (one.id === 14 ? order : one))); }}>Ship 14</button></ul>;
}
/** Every row keeps its own copy, and the list does not reach it any more. */
function CopyRow({ order }) {
  const [mine] = useState(order);
  return <li>{mine.customer} <b data-t={`row-${mine.id}`}>{mine.status}</b></li>;
}
function Copies() {
  const [orders, change] = useOrders();
  return <ul data-now={statusOf(orders, 12)}>{orders.map((order) => <CopyRow key={order.id} order={order} />)}<button data-t="act" onClick={() => change(12)}>Ship 12</button></ul>;
}
function Selected() {
  const [orders, change] = useOrders(), [selected, select] = useState(null);
  useEffect(() => { select(orders[0] ?? null); }, [orders.length]);
  return <main data-now={statusOf(orders, 12)}>{orders.map(({ id, customer }) => <p key={id}>{customer}</p>)}{selected && <h2 data-t="selected">{selected.status}</h2>}<button data-t="act" onClick={() => change(12)}>Ship 12</button></main>;
}

/** The filter says "shipped", and so does the choice for all checked rows: neither is a copy of this order. */
const Filter = createContext(null);
function FilteredRow({ order }) {
  return <li title={useContext(Filter)}>{order.customer} <b data-t={`row-${order.id}`}>{order.status}</b></li>;
}
function Filtered() {
  const [orders, change] = useOrders();
  return <Filter.Provider value="shipped"><ul data-now={statusOf(orders, 14)}>{orders.map((order) => <FilteredRow key={order.id} order={order} />)}<button data-t="act" onClick={() => change(14)}>Ship 14</button></ul></Filter.Provider>;
}
function Table({ orders }) {
  const [next] = useState('shipped');
  return <table title={`Set to ${next}`}><tbody>{orders.map((order) => <tr key={order.id}><td>{order.customer}</td><td data-t={`row-${order.id}`}>{order.status}</td></tr>)}</tbody></table>;
}
function Bulk() {
  const [orders, change] = useOrders();
  return <main data-now={statusOf(orders, 14)}><Table orders={orders} /><button data-t="act" onClick={() => change(14)}>Ship 14</button></main>;
}

/** More states than anybody needs, and one long text among them. */
function Notes({ initial }) {
  const [status, setStatus] = useState(initial.status), notes = Array.from({ length: 25 }, (_, i) => useState(i ? `note ${i}` : 'n'.repeat(201))[0]);
  return <main data-now={status} title={notes.join()}><button data-t="written">pending</button><button data-t="act" onClick={() => setStatus('shipped')}>Ship</button></main>;
}

const { order, orders, review } = window.data;
show({ Board: <Board initial={orders} />, Filtered, Bulk, Notes: <Notes initial={order} />, Tabs, Select, OrderView: <OrderView initial={order} />, OrderButtons: <OrderButtons initial={order} />, Parent, Rating: <Rating initial={review} />, List, ListByPlace, Copies, Selected });
