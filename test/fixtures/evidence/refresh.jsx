// A click has changed a row, and an old value is still on the page: on purpose, or because somebody forgot to refresh it.
// What is right for each page stands in test/refresh.test.mjs.
import React, { createContext, memo, useContext, useEffect, useState } from 'react';
import { show } from './page.jsx';

const call = async (address, body) => (await fetch(address, body && { method: 'PUT', body: JSON.stringify(body) })).json();
const ship = (id) => call(`/api/orders/${id}`, { status: 'shipped' });
const money = (amount) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
function useLoaded(address) {
  const [data, setData] = useState(null);
  useEffect(() => { call(address).then(setData); }, [address]);
  return [data, setData];
}

// ---- Healthy: the old value is there on purpose.

/** The page remembers what the status was, to offer the way back. */
function Undo() {
  const [order, setOrder] = useLoaded('/api/orders/12'), [before, setBefore] = useState(null);
  const change = async () => {
    const saved = await ship(order.id);
    setBefore(order.status);
    setOrder(saved);
  };
  return order && <main><h1>Order {order.id}</h1><p>Status: <b data-t="now">{order.status}</b></p><button data-t="act" onClick={change}>Ship</button>
    {before && <p>It was <i data-t="was">{before}</i>. <button onClick={() => setBefore(null)}>Undo</button></p>}</main>;
}

/** The price that the server gave is crossed out beside the new one. */
function Sale({ product }) {
  const [price, setPrice] = useState(product.price);
  const cut = async () => setPrice((await call(`/api/products/${product.id}`, { price: 15 })).price);
  return <main><h1>{product.name}</h1><p>{price < product.price && <s data-t="was">{money(product.price)}</s>} <strong data-t="now">{money(price)}</strong></p>
    <button data-t="act" onClick={cut}>Start the sale</button></main>;
}

/** The five answers are written out, and the chosen one is only marked. */
function Stars({ review }) {
  const [rating, setRating] = useState(review.rating);
  const rate = async (next) => setRating((await call(`/api/reviews/${review.id}`, { rating: next })).rating);
  return <fieldset><legend>How was it?</legend>{[1, 2, 3, 4, 5].map((n) => <label key={`star-${n}`}>
    <input type="radio" name="rating" checked={n === rating} onChange={() => rate(n)} data-t={n === 5 ? 'act' : undefined} /> <span data-t={`star-${n}`}>{n}</span></label>)}</fieldset>;
}

/** What is done leaves the list. The heading only names the filter. */
function Queue() {
  const [status] = useState('pending'), [orders, setOrders] = useLoaded(`/api/orders?status=${status}`);
  const done = async (id) => {
    await ship(id);
    setOrders((all) => all.filter((order) => order.id !== id));
  };
  return orders && <main><h1>Orders</h1><p>Filter: <b data-t="filter">{status}</b></p>{orders.length ? <ul>{orders.map((order) => <li key={order.id}>#{order.id} {order.customer}
    <button data-t="act" onClick={() => done(order.id)}>Ship</button></li>)}</ul> : <p>Nothing left to do</p>}</main>;
}

// ---- Stale: the old value should be gone.

/** A row is only drawn again if its id changes. */
const MemoRow = memo(function MemoRow({ order }) {
  return <tr><td>#{order.id}</td><td>{order.customer}</td><td data-t={`row-${order.id}`}>{order.status}</td></tr>;
}, (before, after) => before.order.id === after.order.id);
function Memoized() {
  const [orders, setOrders] = useLoaded('/api/orders');
  const change = async () => {
    const saved = await ship(12);
    setOrders((all) => all.map((order) => (order.id === saved.id ? saved : order)));
  };
  return orders && <main><table><tbody>{orders.map((order) => <MemoRow key={order.id} order={order} />)}</tbody></table><button data-t="act" onClick={change}>Ship #12</button></main>;
}

/** The answer goes into the panel beside the table. A row asks for the open order only to mark itself, and shows what the list had. */
const Open = createContext(null);
function OpenRow({ order }) {
  const open = useContext(Open);
  return <tr className={open?.id === order.id ? 'open' : ''}><td>#{order.id}</td><td data-t={`row-${order.id}`}>{order.status}</td></tr>;
}
function Panel({ onShip }) {
  const open = useContext(Open);
  return <aside><h2>Order {open.id}</h2><p>For {open.customer}</p><button data-t="act" disabled={open.status !== 'pending'} onClick={onShip}>Ship</button></aside>;
}
function Beside() {
  const [orders] = useLoaded('/api/orders'), [open, setOpen] = useState(null);
  useEffect(() => { if (orders) setOpen(orders[0]); }, [orders]);
  return open && <Open.Provider value={open}><table><tbody>{orders.map((order) => <OpenRow key={order.id} order={order} />)}</tbody></table><Panel onShip={async () => setOpen(await ship(open.id))} /></Open.Provider>;
}

/** A message says what was saved. The status above it is still the one that the server gave. */
function Message({ order }) {
  const [saved, setSaved] = useState(null);
  return <main><h1>Order {order.id}</h1><p>Status: <b data-t="status">{order.status}</b></p><button data-t="act" onClick={async () => setSaved(await ship(order.id))}>Ship</button>
    {saved && <p role="status">Order {saved.id} is now {saved.status}.</p>}</main>;
}

const { order, product, review } = window.data;
show({ Undo, Sale: <Sale product={product} />, Stars: <Stars review={review} />, Queue, Memoized, Beside, Message: <Message order={order} /> });
