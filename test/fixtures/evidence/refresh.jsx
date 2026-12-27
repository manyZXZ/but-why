// A click has changed a row, and an old value is still on the page: on purpose, or because somebody forgot to refresh it.
// What is right for each page stands in test/refresh.test.mjs.
import React, { createContext, isValidElement, memo, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { show } from './page.jsx';

const call = async (address, body) => (await fetch(address, body && { method: 'PUT', body: JSON.stringify(body) })).json();
const drop = (address) => fetch(address, { method: 'DELETE' });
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
function Sale({ product, to = 15 }) {
  const [price, setPrice] = useState(product.price);
  const cut = async () => setPrice((await call(`/api/products/${product.id}`, { price: to })).price);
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
function Average({ review, to = 4.3333 }) {
  const [now, setNow] = useState(review);
  return <main><p>Rating: {now.rating.toFixed(1)}</p>{now.rating !== review.rating && <small>was <i data-t="was">{review.rating}</i></small>}
    <button data-t="act" onClick={async () => setNow(await call(`/api/reviews/${now.id}`, { rating: to }))}>Vote</button></main>;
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

/** So many per customer, whatever is in stock. */
function Limit({ product, limit }) {
  const [stock, setStock] = useState(product.stock);
  return <main><h1>{product.name}</h1><p>{stock} in stock</p><p>At most <b data-t="limit">{limit}</b> per customer</p>
    <button data-t="act" onClick={async () => setStock((await call(`/api/products/${product.id}`, { stock: stock - 1 })).stock)}>Buy one</button></main>;
}

/** What was paid is remembered, and the cart is empty now. A page says that in words. */
function Paid({ cart }) {
  const [mine, setMine] = useState(cart), [paid, setPaid] = useState(null);
  const pay = async () => {
    const { total } = mine;
    setMine(await call(`/api/carts/${mine.id}`, { total: 0 }));
    setPaid(total);
  };
  return paid === null ? <main>Total <b>{money(mine.total)}</b> <button data-t="act" onClick={pay}>Pay</button></main> : <main><p>You paid <b data-t="paid">{money(paid)}</b>.</p><p>Your cart is empty.</p></main>;
}
/** The same with a message of its own, and the cart is loaded by the page. */
const Thanks = ({ amount }) => <main><p>You paid <b data-t="paid">{money(amount)}</b>.</p><p>Your cart is empty.</p></main>;
function PaidLater() {
  const [cart, setCart] = useLoaded('/api/carts/3'), [paid, setPaid] = useState(null);
  const pay = async () => {
    const { total } = cart;
    setCart(await call('/api/carts/3', { total: 0 }));
    setPaid(total);
  };
  return cart && (paid === null ? <main>Total <b>{money(cart.total)}</b> <button data-t="act" onClick={pay}>Pay</button></main> : <Thanks amount={paid} />);
}

/** All that was left is bought at once. */
function SoldOut({ product }) {
  const [stock, setStock] = useState(product.stock), [bought, setBought] = useState(0);
  const buy = async () => {
    setStock((await call(`/api/products/${product.id}`, { stock: 0 })).stock);
    setBought(stock);
  };
  return <main><h1>{product.name}</h1>{bought ? <p>You bought <b data-t="bought">{bought}</b>. Sold out!</p> : <p>{stock} in stock</p>}<button data-t="act" onClick={buy}>Buy all</button></main>;
}

/** The heading names the room that is looked at. Its last booking has moved to another one. */
function Room() {
  const [room] = useState(12), [bookings, setBookings] = useLoaded(`/api/bookings?room=${room}`);
  const move = async ({ id }) => {
    await call(`/api/bookings/${id}`, { room: 14 });
    setBookings((all) => all.filter((booking) => booking.id !== id));
  };
  return bookings && <main><h1>Room <span data-t="room">{room}</span></h1>{bookings.length ? <ul>{bookings.map((booking) => <li key={booking.id}>{booking.day} <button data-t="act" onClick={() => move(booking)}>Move to 14</button></li>)}</ul> : <p>Nobody is here</p>}</main>;
}

/** The message names what is gone, to offer the way back. */
const Gone = ({ item }) => <p role="status">Deleted <b data-t="gone">{item.name}</b>. <button>Undo</button></p>;
const Items = ({ items, onDelete }) => <ul>{items.map((item) => <li key={item.id}>{item.name} <button data-t={item.id === 1 ? 'act' : undefined} onClick={() => onDelete(item)}>Delete</button></li>)}</ul>;
function Deleted() {
  const [items, setItems] = useLoaded('/api/items'), [gone, setGone] = useState(null);
  const remove = async (item) => {
    await drop(`/api/items/${item.id}`);
    setItems((all) => all.filter(({ id }) => id !== item.id));
    setGone(item);
  };
  return items && <main><Items items={items} onDelete={remove} />{gone && <Gone item={gone} />}</main>;
}
/** The same where the server makes the list again after the click, as with `revalidatePath`. */
function DeletedBelow({ items, refresh }) {
  const [gone, setGone] = useState(null);
  const remove = async (item) => {
    await drop(`/api/items/${item.id}`);
    setGone(item);
    refresh(items.filter(({ id }) => id !== item.id));
  };
  return <main><Items items={items} onDelete={remove} />{gone && <Gone item={gone} />}</main>;
}
/** The page of one order stays open, and says that the order is gone. */
function DeletedOrder({ order }) {
  const [isGone, setIsGone] = useState(false);
  const remove = async () => {
    await drop(`/api/orders/${order.id}`);
    setIsGone(true);
  };
  return isGone ? <main><p>The order of <b data-t="gone">{order.customer}</b> is deleted.</p><a href="#orders">Back to all orders</a></main> : <main><h1>{order.customer}</h1><button data-t="act" onClick={remove}>Delete</button></main>;
}

/** What was in the cart is listed once more after paying. Paying has emptied the cart. */
function Receipt() {
  const [cart, setCart] = useLoaded('/api/cart_items'), [bought, setBought] = useState(null);
  const pay = async () => {
    await drop('/api/cart_items');
    setBought(cart);
    setCart([]);
  };
  if (bought) return <main><h1>Thank you!</h1><p>You bought:</p><ul>{bought.map((line) => <li key={line.id}>{line.qty} × <b data-t={line.id === 31 ? 'line' : undefined}>{line.product}</b></li>)}</ul></main>;
  return cart && <main><ul>{cart.map((line) => <li key={line.id}>{line.product}</li>)}</ul><button data-t="act" onClick={pay}>Pay</button></main>;
}
/** Every message is an entry of a list, with a number of its own. `Paged`: the page keeps its items in an object. */
const Paged = () => <Messages paged />;
function Messages({ paged = false }) {
  const [data, setData] = useState(null), items = paged ? data?.items : data, [messages, setMessages] = useState([]);
  const setItems = (change) => setData((old) => (paged ? { ...old, items: change(old.items) } : change(old)));
  useEffect(() => { call('/api/items').then((all) => setData(paged ? { page: 1, items: all } : all)); }, [paged]);
  const remove = async (item) => {
    await drop(`/api/items/${item.id}`);
    setItems((all) => all.filter(({ id }) => id !== item.id));
    setMessages((all) => [...all, { no: all.length + 1, item }]);
  };
  return items && <main><Items items={items} onDelete={remove} /><div role="status">{messages.map(({ no, item }) => <p key={no}>Deleted <b data-t="gone">{item.name}</b> <button>Undo</button></p>)}</div></main>;
}
/** Two reviews are counted, and by chance two are in stock. The page only says "In stock". */
function Reviews({ product, reviews }) {
  const [has, setHas] = useState(product.stock > 0);
  const buy = async () => setHas((await call(`/api/products/${product.id}`, { stock: 1 })).stock > 0);
  return <main><h1>{product.name}</h1><p>{has ? 'In stock' : 'Sold out'}</p><button data-t="act" onClick={buy}>Buy one</button><h2><b data-t="count">{reviews.length}</b> reviews</h2><ul>{reviews.map((text) => <li key={text}>{text}</li>)}</ul></main>;
}

// ---- Stale: the old value should be gone.

/** The cart is paid, and nobody empties it on the screen. */
function PaidStays() {
  const [cart] = useLoaded('/api/cart_items');
  return cart && <main><ul>{cart.map((line) => <li key={line.id}><b data-t={line.id === 31 ? 'line' : undefined}>{line.product}</b></li>)}</ul><button data-t="act" onClick={() => drop('/api/cart_items')}>Pay</button></main>;
}
/** The status stands in a store of the app, alone, and the answer is thrown away. */
const store = { order: null, listeners: new Set(), set(order) { this.order = order; this.listeners.forEach((listen) => listen()); } };
const useStore = (pick) => useSyncExternalStore((listen) => { store.listeners.add(listen); return () => store.listeners.delete(listen); }, () => pick(store.order));
const StoreStatus = () => <p>Status: <b data-t="status">{useStore((order) => order.status)}</b></p>;
function OwnStore() {
  const order = useStore((one) => one);
  useEffect(() => { call('/api/orders/12').then((one) => store.set(one)); }, []);
  return order && <main><h1>Order {order.id}</h1><StoreStatus /><button data-t="act" onClick={() => ship(12)}>Ship</button></main>;
}

/** The list still has the row. What is marked in it is a list too. */
function Listed() {
  const [items] = useLoaded('/api/items'), [marked] = useState([]);
  return items && <main><p>{marked.length} marked</p><ul>{items.map((item) => <ItemRow key={item.id} item={item} />)}</ul></main>;
}
/** The same with keys that only count the rows. */
function ListedByIndex() {
  const [items] = useLoaded('/api/items');
  return items && <ul>{items.map((item, i) => <ItemRow key={i} item={item} />)}</ul>;
}
const Delete = ({ id }) => <button data-t={id === 1 ? 'act' : undefined} onClick={() => drop(`/api/items/${id}`)}>Delete</button>;
const ItemRow = ({ item }) => <li><span data-t={`item-${item.id}`}>{item.name}</span> <Delete id={item.id} /></li>;
const Name = ({ text }) => <b data-t={text === 'Old mug' ? 'item-1' : undefined}>{text}</b>;
/** Elements as a server component makes them: their owner is no component of the page, and nobody there knows what it had read. */
const SERVER = { name: 'ItemsPage', env: 'Server', key: null, owner: null, props: {} };
function fromServer(node) {
  if (Array.isArray(node)) return node.map(fromServer);
  if (!isValidElement(node)) return node;
  return Object.create(Object.getPrototypeOf(node), { ...Object.getOwnPropertyDescriptors(node), _owner: { value: SERVER, enumerable: true },
    props: { value: { ...node.props, children: fromServer(node.props.children) }, enumerable: true } });
}

/** The new price is typed. Without its decimals it would be the old one. */
function Price({ product }) {
  const [typed, setTyped] = useState('');
  return <main><h1>{product.name}</h1><p>Price: <b data-t="price">{money(product.price)}</b></p><input data-t="type" value={typed} onChange={(event) => setTyped(event.target.value)} /><button data-t="act" onClick={() => call(`/api/products/${product.id}`, { price: Number(typed) })}>Save</button></main>;
}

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

const { account, booking, cart, items, order, orders, plenty, product, review } = window.data;
if (window.page === 'DeletedBelow') {
  const root = createRoot(document.getElementById('root')), draw = (now) => root.render(<DeletedBelow items={now} refresh={draw} />);
  draw(items);
} else show({ SaleNine: <Sale product={product} to={9} />, Rated: <Average review={review} to={4.25} />, Limit: <Limit product={plenty} limit={10} />, Paid: <Paid cart={cart} />, PaidLater, SoldOut: <SoldOut product={plenty} />, Room, Receipt, Messages, Paged, Reviews: <Reviews product={product} reviews={['Great', 'Fine']} />, PaidStays, OwnStore, Deleted, DeletedOrder: <DeletedOrder order={order} />,
  Listed, ListedByIndex, ServerRows: fromServer(<ul>{items.map((item) => <ItemRow key={item.id} item={item} />)}</ul>),
  ServerList: fromServer(<ul>{items.map((item) => <li key={item.id}><span data-t={`item-${item.id}`}>{item.name}</span> <Delete id={item.id} /></li>)}</ul>),
  ServerNames: fromServer(<ul>{items.map((item) => <li key={`item-${item.id}`}><Name text={item.name} /> <Delete id={item.id} /></li>)}</ul>), Price: <Price product={product} />,
  Undo, Sale: <Sale product={product} />, Stars: <Stars review={review} />, Queue, Routed, Aside, Changed, UndoRows: <UndoRows orders={orders} />, Details: <Details orders={orders} />, Moved: <Moved booking={booking} />, Average: <Average review={review} />, Cleared, Plans: <Plans account={account} />,
  Steps: <Steps order={order} />, Memoized, Beside, Message: <Message order={order} />, Edited, EditedList: <EditedList orders={orders} />, Draft: <Draft order={order} />, Copied, Forgotten, Elsewhere, Stock: <Stock product={product} />, Count: <Count product={product} /> });
