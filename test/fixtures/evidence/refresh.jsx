// A click has changed a row, and an old value is still on the page: on purpose, or because somebody forgot to refresh it.
// What is right for each page stands in test/refresh.test.mjs.
import React, { createContext, memo, useContext, useEffect, useMemo, useState } from 'react';
import { show } from './page.jsx';

const call = async (address, body) => (await fetch(address, body && { method: 'PUT', body: JSON.stringify(body) })).json();
const ship = (id) => call(`/api/orders/${id}`, { status: 'shipped' });
const money = (amount) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
const dayOf = (text) => new Date(`${text}T12:00:00`).toLocaleDateString('en-US', { dateStyle: 'medium' });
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

/** The same with the filter in the address, as a router gives it, and a heading that is a component of its own. */
const Params = createContext(null);
const Title = ({ text, size }) => <h1 className={size}><span data-t="title">{text}</span></h1>;
function FilteredList() {
  const params = useContext(Params), [orders, setOrders] = useLoaded(`/api/orders?status=${params.status}`);
  return orders && <main><Title text={params.status} size="big" /><p>Only <b data-t="param">{params.status}</b></p><button data-t="act" onClick={async () => { await ship(12); setOrders([]); }}>Ship all</button></main>;
}
const Routed = () => <Params.Provider value={{ status: 'pending' }}><FilteredList /></Params.Provider>;

/** The filter is at the top, and the open order is loaded by a component of its own. */
function OpenOrder() {
  const [order, setOrder] = useLoaded('/api/orders/12');
  return order && <section><h2>Order {order.id}</h2><p>Status: <b data-t="now">{order.status}</b></p><button data-t="act" onClick={async () => setOrder(await ship(12))}>Ship</button></section>;
}
function Aside() {
  const [filter] = useState('pending');
  return <main><p>Show: <b data-t="filter">{filter}</b></p><OpenOrder /></main>;
}

/** Both values stand in the message. */
function Changed() {
  const [order, setOrder] = useLoaded('/api/orders/12'), [change, setChange] = useState(null);
  const save = async () => {
    const saved = await ship(order.id);
    setChange({ from: order.status, to: saved.status });
    setOrder(saved);
  };
  return order && <main><h1>Order {order.id}</h1><button data-t="act" onClick={save}>Ship</button>{change && <p>Changed from <b data-t="was">{change.from}</b> to <b>{change.to}</b></p>}</main>;
}

/** Every row can take its last change back. */
function UndoRow({ order }) {
  const [now, setNow] = useState(order);
  return <li>#{now.id} {now.status} {now.status !== order.status && <small>was <i data-t="was">{order.status}</i></small>} {order.id === 12 && <button data-t="act" onClick={async () => setNow(await ship(12))}>Ship</button>}</li>;
}
const UndoRows = ({ orders }) => <ul>{orders.map((order) => <UndoRow key={order.id} order={order} />)}</ul>;

/** A row of the list has two rows in the table. */
function DetailRow({ order }) {
  const [now, setNow] = useState(order);
  return <><tr><td>#{now.id}</td><td>{now.status}</td><td>{order.id === 12 && <button data-t="act" onClick={async () => setNow(await ship(12))}>Ship</button>}</td></tr>
    {now.status !== order.status && <tr><td colSpan="3">Before that: <i data-t="was">{order.status}</i></td></tr>}</>;
}
const Details = ({ orders }) => <table><tbody>{orders.map((order) => <DetailRow key={order.id} order={order} />)}</tbody></table>;

/** The new day stands in a sentence, and the old one is crossed out. */
function Moved({ booking }) {
  const [now, setNow] = useState(booking);
  return <main>{now.day === booking.day ? <p>{`Your table is booked for ${dayOf(now.day)}.`}</p> : <p>{`Your table is now booked for ${dayOf(now.day)}.`} <s data-t="was">{dayOf(booking.day)}</s></p>}
    <button data-t="act" onClick={async () => setNow(await call(`/api/bookings/${now.id}`, { day: '2027-01-08' }))}>Move to Friday</button></main>;
}

/** The new average is rounded on the screen. */
function Average({ review }) {
  const [now, setNow] = useState(review);
  return <main><p>Rating: {now.rating.toFixed(1)}</p>{now.rating !== review.rating && <small>was <i data-t="was">{review.rating}</i></small>}
    <button data-t="act" onClick={async () => setNow(await call(`/api/reviews/${now.id}`, { rating: 4.3333 }))}>Vote</button></main>;
}

/** Nothing can stand in the place of a note that is gone. */
function Cleared() {
  const [note, setNote] = useLoaded('/api/notes/5'), [before, setBefore] = useState(null);
  const clear = async () => { setBefore(note.text); setNote(await call('/api/notes/5', { text: null })); };
  return note && <main>{note.text === null ? <p>The note is gone. It was: <q data-t="was">{before}</q> <button>Undo</button></p> : <p>{note.text}</p>}<button data-t="act" onClick={clear}>Clear</button></main>;
}

/** The answer has no id, as for "my account". Both plans are written out. */
function Plans({ account }) {
  const [mine, setMine] = useState(account), choose = async (plan) => setMine(await call('/api/accounts/1', { plan }));
  return <main><p>{mine.seats} seats</p><button className={mine.plan === 'free' ? 'on' : ''} data-t="plan-free" onClick={() => choose('free')}>free</button><button data-t="act" onClick={() => choose('pro')}>pro</button></main>;
}

/** The steps are written out, and the page says where the order is. */
function Steps({ order }) {
  const [now, setNow] = useState(order);
  return <main><p>Now: {now.status}</p><ol><li data-t="step">pending</li><li>shipped</li><li>delivered</li></ol><button data-t="act" onClick={async () => setNow(await ship(12))}>Next</button></main>;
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

/** The select says what was saved, the text beside it does not. The next row was shipped before. */
function EditRow({ order }) {
  const [next, setNext] = useState(order.status), isFirst = order.id === 12;
  return <li>#{order.id} <b data-t={`row-${order.id}`}>{order.status}</b> <select data-t={isFirst ? 'pick' : undefined} value={next} onChange={(event) => setNext(event.target.value)}><option>pending</option><option>shipped</option></select>
    <button data-t={isFirst ? 'act' : undefined} onClick={() => ship(order.id)}>Save</button></li>;
}
function Edited() {
  const [orders] = useLoaded('/api/orders');
  return orders && <ul>{orders.map((order) => <EditRow key={order.id} order={order} />)}</ul>;
}
const EditedList = ({ orders }) => <ul>{orders.map((order) => <EditRow key={order.id} order={order} />)}</ul>;

/** The form has a draft of the whole order. */
function Draft({ order }) {
  const [form, setForm] = useState(order);
  return <main><p>Status: <b data-t="status">{order.status}</b></p><input data-t="type" value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })} /><button data-t="act" onClick={() => ship(order.id)}>Save</button></main>;
}

/** The parent refreshes, but the child has copied the status when it was new. */
function CopiedStatus({ order }) {
  const [status] = useState(order.status);
  return <b data-t="status">{status}</b>;
}
function Copied() {
  const [order, setOrder] = useLoaded('/api/orders/12');
  return order && <main><p>Status: <CopiedStatus order={order} /></p><button data-t="act" onClick={async () => setOrder(await ship(12))}>Ship</button></main>;
}

/** The order is not among what the memo depends on. */
const Badge = ({ order }) => <b data-t="status">{order.status}</b>;
function Forgotten() {
  const [order, setOrder] = useLoaded('/api/orders/12'), badge = useMemo(() => order && <Badge order={order} />, [order?.id]);
  return order && <main><p>Status: {badge}</p><button data-t="act" onClick={async () => setOrder(await ship(12))}>Ship</button></main>;
}

/** The answer goes into another state than the one on the screen. */
function Elsewhere() {
  const [status, setStatus] = useState(null), [saved, setSaved] = useState(null);
  useEffect(() => { call('/api/orders/12').then((order) => setStatus(order.status)); }, []);
  return status && <main><p>Status: <b data-t="status">{status}</b></p><button data-t="act" onClick={async () => setSaved(await ship(12))}>Ship</button>{saved && <p>Order {saved.id} is saved</p>}</main>;
}

/** One is chosen, and one is left afterwards. That is a coincidence. */
function Stock({ product }) {
  const [count, setCount] = useState(1);
  return <main><h1>{product.name}</h1><p>In stock: <b data-t="stock">{product.stock}</b></p><button onClick={() => setCount(count - 1)}>-</button> <span>{count}</span> <button onClick={() => setCount(count + 1)}>+</button>
    <button data-t="act" onClick={() => call(`/api/products/${product.id}`, { stock: product.stock - count })}>Buy</button></main>;
}
/** The new stock is typed, so it is a text and not a number. */
function Count({ product }) {
  const [typed, setTyped] = useState('');
  return <main><h1>{product.name}</h1><p>In stock: <b data-t="stock">{product.stock}</b></p><input data-t="type" value={typed} onChange={(event) => setTyped(event.target.value)} /><button data-t="act" onClick={() => call(`/api/products/${product.id}`, { stock: Number(typed) })}>Save</button></main>;
}

const { account, booking, order, orders, product, review } = window.data;
show({ Undo, Sale: <Sale product={product} />, Stars: <Stars review={review} />, Queue, Routed, Aside, Changed, UndoRows: <UndoRows orders={orders} />, Details: <Details orders={orders} />, Moved: <Moved booking={booking} />, Average: <Average review={review} />, Cleared, Plans: <Plans account={account} />,
  Steps: <Steps order={order} />, Memoized, Beside, Message: <Message order={order} />, Edited, EditedList: <EditedList orders={orders} />, Draft: <Draft order={order} />, Copied, Forgotten, Elsewhere, Stock: <Stock product={product} />, Count: <Count product={product} /> });
