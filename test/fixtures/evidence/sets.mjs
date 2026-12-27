// The pages with their data, what their requests read from the database, and for every text the cell it really came from.
// 'computed': worked out on the server, only the answer holds it. 'no cell': the page made it up, for example a count.
const read = (table, key, column, value, requestId) => ({ requestId, table, key, column, value });
const row = (table, id, columns, url) => {
  const key = { id: String(id) };
  return Object.entries({ id, ...columns }).map(([column, value]) => read(table, key, column, value, `GET ${url}`));
};
const nobody = (table, columns, url) => Object.entries(columns).map(([column, value]) => read(table, null, column, value, `GET ${url}`));      // the query did not select the key
const snake = (field) => field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
/** Every single field of these objects is a column. */
const rows = (table, list, url) => list.flatMap(({ id, ...fields }) => row(table, id,
  Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value !== 'object').map(([field, value]) => [snake(field), value])), url));
const pages = (file) => (page, data, reads, truth) => ({ file, page, data, reads, truth });

// ---- shapes.jsx
const pair = [{ id: 'u1', name: 'Ada', coins: 20 }, { id: 'u2', name: 'Bo', coins: 20 }];
const hundred = Array.from({ length: 100 }, (_, i) => ({ id: `r${i + 1}`, name: `Row ${i + 1}`, coins: i + 1 === 10 || i + 1 === 80 ? 20 : 1000 + i }));
const shape = (page) => {
  const reads = page === 'long' ? rows('users', hundred, '/api/rows?n=100')
    : [...rows('users', [pair[0]], '/api/me?id=u1'), ...rows('users', pair, '/api/users'), ...(page.startsWith('order') ? row('orders', 'u1', { user_id: 'u2', total: 5 }, '/api/orders') : [])];
  const truth = page === 'long' ? { 'row-r80': 'users.coins[r80]' } : ['deep', 'header', 'sized'].includes(page) ? { mine: 'users.coins[u1]' } : { 'row-u2': 'users.coins[u2]' };
  return { file: 'shapes', page, data: { '/api/me?id=u1': pair[0], '/api/users': pair, '/api/rows?n=100': hundred }, reads, truth };
};
const shapes = ['layout', 'provider', 'long', 'table', 'deep', 'layout-index', 'row-index', 'badge', 'badge-row', 'render-prop', 'auth-row', 'order', 'auth-index', 'drill-index',
  'order-join', 'order-inline', 'order-plain', 'hidden', 'hidden-index', 'hidden-layout', 'header', 'store-index', 'spread-index', 'sized', 'query'].map(shape);

// ---- plain.jsx
const plain = pages('plain');
const ali = { id: 'u1', name: 'Ali', coins: 20 }, player = { ...ali, points: 35, level: 2, wins: 0 };
const many = Array.from({ length: 20 }, (_, i) => ({ id: `u${i + 1}`, name: `User ${i + 1}`, coins: i === 4 ? 20 : i === 8 ? 2 : 100 + i }));
const ranks = Array.from({ length: 14 }, (_, i) => ({ id: `r${i + 1}`, name: `P${i}`, score: i === 0 ? 1 : i === 11 ? 12 : 90 - i }));
const three = [ali, { id: 'u2', name: 'Bora', coins: 20 }, { id: 'u3', name: 'Can', coins: 75 }];
const stock = [{ id: 7, name: 'Zebra', stock: 20 }, { id: 3, name: 'Apple', stock: 20 }, { id: 4, name: 'Mug', stock: 8 }], [zebra, apple] = [stock[0], { ...stock[1], stock: 9 }];
const lamp = { id: 5, name: 'Lamp', price: 30, related: [{ id: 8, name: 'Bulb', price: 30 }, { id: 9, name: 'Cord', price: 12 }] };
const list = [{ id: 'u1', coins: 10 }, { id: 'u2', coins: 30 }, { id: 'u3', coins: 20 }];
const plainPages = [
  plain('Cart', { '/api/cart': { items: [{ id: 1, name: 'Pen', price: 30, quantity: 1, lineTotal: 30 }], total: 30 } },
    [...row('items', 1, { name: 'Pen', price: 30 }, '/api/cart'), ...row('cart_lines', 8, { item_id: 1, quantity: 1 }, '/api/cart')],
    { price: 'items.price[1]', line: 'computed', total: 'computed' }),
  plain('Users', { '/api/users': many }, rows('users', many, '/api/users'), { count: 'no cell', 'page-2': 'no cell', 'coins-u5': 'users.coins[u5]' }),
  plain('Home', { '/api/coins': { coins: 20 }, '/api/leaderboard': [{ id: 'u2', name: 'Bora', coins: 20 }, { id: 'u1', name: 'Ali', coins: 5 }] },
    [...row('users', 'me', { coins: 20 }, '/api/coins'), ...row('users', 'u2', { name: 'Bora', coins: 20 }, '/api/leaderboard'), ...row('users', 'u1', { name: 'Ali', coins: 5 }, '/api/leaderboard')],
    { mine: 'users.coins[me]', 'board-u2': 'users.coins[u2]' }),
  plain('Orders', { '/api/orders': [{ id: 2, total: 99, user: { id: 7, name: 'Gül', points: 20 } }, { id: 9, total: 5, user: { id: 2, name: 'Bora', points: 20 } }] },
    [...row('orders', 2, { total: 99 }, '/api/orders'), ...row('orders', 9, { total: 5 }, '/api/orders'),
      ...row('users', 7, { name: 'Gül', points: 20 }, '/api/orders'), ...row('users', 2, { name: 'Bora', points: 20 }, '/api/orders')],
    { 'points-2': 'users.points[7]', 'points-9': 'users.points[2]' }),
  plain('Profile', { '/api/me': ali }, rows('users', [ali], '/api/me'),
    { stat: 'users.coins[u1]', wrapped: 'users.coins[u1]', static: 'no cell', literal: 'no cell', inline: 'no cell', formatted: 'users.coins[u1]' }),
  plain('Shop', { '/api/me': ali, '/api/products': [{ id: 5, name: 'Lamp', priceCents: 2000 }] },
    [...rows('users', [ali], '/api/me'), ...row('products', 5, { name: 'Lamp', price_cents: 2000 }, '/api/products')], { cents: 'products.price_cents[5]' }),
  plain('Wallet', { '/api/wallet': ali },
    [...row('users', 'u1', { name: 'Ali' }, '/api/wallet'), ...row('wallets', 'w1', { user_id: 'u1', coins: 20 }, '/api/wallet'), ...row('products', 'p3', { price: 20 }, '/api/wallet')],
    { merged: 'wallets.coins[w1]' }),
  plain('Booking', { '/api/me': ali }, rows('users', [ali], '/api/me'), { me: 'users.coins[u1]', 'day-20': 'no cell' }),
  plain('StatPage', { '/api/me': ali }, [...rows('users', [ali], '/api/me'), ...row('products', 'p3', { price: 20 }, '/api/x')], { stat: 'users.coins[u1]' }),
  plain('IndexList', { '/api/items': stock }, rows('items', stock, '/api/items'), { 'q-3': 'items.stock[3]', 'q-4': 'items.stock[4]' }),
  plain('CtxPage', { '/api/me': player }, rows('users', [ali], '/api/me'), { ctx: 'users.coins[u1]' }),
  plain('StorePage', { '/api/me': player }, rows('users', [ali], '/api/me'), { store: 'users.coins[u1]' }),
  plain('Dash', { '/api/me': player, '/api/users': Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, name: `M${i}` })) }, rows('users', [player], '/api/me'),
    { notes: 'no cell', members: 'no cell', pageno: 'no cell', coins: 'users.coins[u1]', points: 'users.points[u1]', wins: 'users.wins[u1]' }),
  plain('Rank', { '/api/rank': ranks }, rows('users', ranks, '/api/rank'), { 'no-r1': 'no cell', 'no-r12': 'no cell', 'score-r3': 'users.score[r3]' }),
  plain('OrderLines', { '/api/lines': [{ id: 1, name: 'Pen', quantity: 12 }, { id: 2, name: 'Mug', quantity: 3 }] },
    [...nobody('order_items', { quantity: 12 }, '/api/lines'), ...nobody('order_items', { quantity: 3 }, '/api/lines'), ...row('orders', 1, {}, '/api/lines'), ...row('cart_items', 1, { quantity: 12 }, '/api/cart')],
    { 'qty-1': 'order_items.quantity[?]' }),
  plain('Detail', { '/api/items': [zebra, apple] }, rows('items', [zebra, apple], '/api/items'), { detail: 'items.stock[7]' }),
  plain('F1', { '/api/users': three }, rows('users', three, '/api/users'), { 'coins-u2': 'users.coins[u2]', 'coins-u3': 'users.coins[u3]' }),
  plain('F2', { '/api/users': three }, rows('users', three, '/api/users'), { 'pk-u2': 'users.coins[u2]' }),
  plain('F3', { '/api/users': three }, rows('users', three, '/api/users'), { 'map-u2': 'users.coins[u2]' }),
  plain('F4', { '/api/orders': [{ id: 1, items: [{ id: 2, name: 'Pen', price: 30 }] }, { id: 2, items: [{ id: 1, name: 'Mug', price: 30 }] }] },
    [...row('orders', 1, {}, '/api/orders'), ...row('orders', 2, {}, '/api/orders'), ...row('items', 2, { name: 'Pen', price: 30 }, '/api/orders'), ...row('items', 1, { name: 'Mug', price: 30 }, '/api/orders')],
    { 'n-1-2': 'items.price[2]', 'n-2-1': 'items.price[1]' }),
  plain('F6', { '/api/order': { id: 7, status: 'paid', total: 45 } }, row('orders', 7, { status: 'paid', total: 45 }, '/api/order'), { 'step-paid': 'no cell', 'step-shipped': 'no cell', status: 'orders.status[7]' }),
  plain('F8', { '/api/product': lamp }, rows('items', [lamp], '/api/product'), { fr: 'items.price[5]' }),
  plain('F9', { '/api/cart': [{ id: 1, name: 'Pen', price: 30, quantity: 1 }, { id: 2, name: 'Mug', price: 12, quantity: 3 }] },
    [...row('items', 1, { name: 'Pen', price: 30 }, '/api/cart'), ...row('items', 2, { name: 'Mug', price: 12 }, '/api/cart')], { 'sum-1': 'computed', 'sum-2': 'computed' }),
  plain('F13', { '/api/product': lamp }, rows('items', [lamp, ...lamp.related], '/api/product'), { main: 'items.price[5]', 'rel-8': 'items.price[8]', 'rel-9': 'items.price[9]' }),
  plain('F16', { '/api/dash': { me: { id: 'u1', coins: 20 }, totals: { pending: 20, paid: 44 } } }, row('users', 'u1', { coins: 20 }, '/api/dash'),
    { mine2: 'users.coins[u1]', 'tot-pending': 'computed', 'tot-paid': 'computed' }),
  plain('F17', { '/api/dash': { list } }, rows('users', list, '/api/dash'), { avg: 'computed', 'l-u3': 'users.coins[u3]' }),
];

// ---- ordinary.jsx
const ordinary = pages('ordinary');
const four = [ali, { id: 'u2', name: 'Bora', coins: 3 }, { id: 'u3', name: 'Can', coins: 20 }, { id: 'u4', name: 'Deniz', coins: 14 }], me = { ...ali, unread: 12 };
const goods = [{ id: 1, name: 'Pen', price: 30, stock: 3 }, { id: 2, name: 'Mug', price: 20, stock: 10 }, { id: 3, name: 'Lamp', price: 45, stock: 20 }];
const hello = { id: 4, title: 'Hello', likes: 2, author: { id: 'u1', name: 'Ali' }, comments: [{ id: 8, body: 'Nice', author: { id: 'u1', name: 'Ali' } }, { id: 9, body: 'Ok', author: { id: 'u2', name: 'Bora' } }] };
const ordinaryPages = [
  ordinary('H1', { '/api/me': me, '/api/products': goods }, [...rows('users', [me], '/api/me'), ...rows('products', goods, '/api/products')],
    { balance: 'users.coins[u1]', 'price-1': 'products.price[1]', 'price-2': 'products.price[2]', 'stock-1': 'products.stock[1]', 'stock-3': 'products.stock[3]', shown: 'no cell', incart: 'no cell' }),
  ordinary('H2', { '/api/users': four }, rows('users', four, '/api/users'), { 'f-u1': 'users.coins[u1]', 'f-u3': 'users.coins[u3]', 'f-u4': 'users.coins[u4]' }),
  ordinary('H3', { '/api/users': four }, rows('users', four, '/api/users'), { 'uc-u3': 'users.coins[u3]', 'uc-u4': 'users.coins[u4]', 'rank-u3': 'no cell', 'rank-u2': 'no cell' }),
  ordinary('H4', { '/api/post': hello }, [...rows('posts', [hello], '/api/post'), ...rows('users', [four[0], four[1]].map(({ id, name }) => ({ id, name })), '/api/post'), ...rows('comments', hello.comments, '/api/post')],
    { title: 'posts.title[4]', by: 'users.name[u1]', likes: 'posts.likes[4]', ncom: 'no cell', 'who-8': 'users.name[u1]', 'who-9': 'users.name[u2]', 'body-9': 'comments.body[9]' }),
  ordinary('H5', { '/api/goal': { id: 'g1', saved: 50, target: 100 } }, row('goals', 'g1', { saved: 50, target: 100 }, '/api/goal'),
    { pct: 'computed', saved: 'goals.saved[g1]', target: 'goals.target[g1]', left: 'computed' }),
  ordinary('H6', { '/api/products': goods }, rows('products', goods, '/api/products'), { 'size-20': 'no cell', 'size-10': 'no cell', cur: 'no cell', 'hp-2': 'products.price[2]', 'hp-3': 'products.price[3]' }),
  ordinary('H7', { '/api/wallet': { id: 'w1', balance: 20 } }, row('wallets', 'w1', { balance: 20 }, '/api/wallet'), { cls: 'wallets.balance[w1]' }),
  ordinary('H8', { '/api/users': four }, rows('users', four, '/api/users'), { sel: 'users.coins[u3]' }),
  ordinary('H9', { '/api/me': me }, rows('users', [me], '/api/me'), { badge: 'users.unread[u1]' }),
  ordinary('H10', { '/api/me': me, '/api/tx': [{ id: 't1', amount: 20 }, { id: 't2', amount: 5 }] },
    [...rows('users', [me], '/api/me'), ...row('transactions', 't1', { amount: 20 }, '/api/tx'), ...row('transactions', 't2', { amount: 5 }, '/api/tx')],
    { mybal: 'users.coins[u1]', 'amt-t1': 'transactions.amount[t1]', 'amt-t2': 'transactions.amount[t2]' }),
];

// ---- rows.jsx
const rowPages = pages('rows');
const myRow = rows('users', [ali], '/api/me'), threeRows = rows('users', three, '/api/users');
const shelf = [{ id: 1, name: 'Zebra', stock: 20 }, { id: 2, name: 'Apple', stock: 20 }, { id: 3, name: 'Mug', stock: 8 }];
const twoOrders = [{ id: 1, no: 'A-1', lines: [{ id: 2, quantity: 12 }] }, { id: 2, no: 'A-2', lines: [{ id: 1, quantity: 12 }, { id: 3, quantity: 40 }] }];
const rowSet = [
  rowPages('Gift', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'c-u2': 'users.coins[u2]', 'mine-u2': 'users.coins[u1]', 'mine-u3': 'users.coins[u1]' }),
  rowPages('SortedIndex', { '/api/items': shelf }, rows('items', shelf, '/api/items'), { 's-1': 'items.stock[1]', 's-2': 'items.stock[2]' }),
  rowPages('Wrapped', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'm-u2': 'users.coins[u2]', 'r-u2': 'users.coins[u2]' }),
  rowPages('Classy', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'k-mine': 'users.coins[u1]', 'k-u2': 'users.coins[u2]' }),
  rowPages('Normal', { '/api/users': three }, threeRows, { 'n-u2': 'users.coins[u2]', 'n-u3': 'users.coins[u3]' }),
  rowPages('Basket', { '/api/basket': [{ id: 1, name: 'Pen', price: 30, quantity: 1 }] },
    [...row('items', 1, { name: 'Pen', price: 30 }, '/api/basket'), ...row('cart_lines', 8, { item_id: 1, quantity: 1 }, '/api/basket')], { 'price-1': 'items.price[1]', sum: 'computed' }),
  rowPages('Admin', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'u2-coins': 'users.coins[u2]', 'u3-coins': 'users.coins[u3]' }),
  rowPages('Orders2', { '/api/orders': twoOrders }, twoOrders.flatMap((order) => [...rows('orders', [order], '/api/orders'), ...rows('order_lines', order.lines, '/api/orders')]),
    { 'l-1': 'order_lines.quantity[1]', 'l-2': 'order_lines.quantity[2]', 'l-3': 'order_lines.quantity[3]' }),
  rowPages('Comments', { '/api/me': ali, '/api/comments': [{ id: 'u1', body: 'Hi', author: three[1] }, { id: 'c2', body: 'Yo', author: three[2] }] },
    [...myRow, ...row('comments', 'u1', { body: 'Hi' }, '/api/comments'), ...row('comments', 'c2', { body: 'Yo' }, '/api/comments'), ...rows('users', [three[1], three[2]], '/api/comments')],
    { 'a-u1': 'users.coins[u2]', 'a-c2': 'users.coins[u3]' }),
  rowPages('Flat', { '/api/me': ali, '/api/flat': [{ id: 'u1', body: 'Hi', userId: 'u2', coins: 20 }] },
    [...myRow, ...row('comments', 'u1', { body: 'Hi' }, '/api/flat'), ...row('users', 'u2', { coins: 20 }, '/api/flat')], { 'f-u1': 'users.coins[u2]' }),
  rowPages('Flat', { '/api/me': ali, '/api/flat': [{ id: 'u1', body: 'Hi', coins: 20 }] },
    [...myRow, ...row('comments', 'u1', { body: 'Hi' }, '/api/flat'), ...nobody('users', { coins: 20 }, '/api/flat')], { 'f-u1': 'users.coins[?]' }),
  rowPages('Picker', { '/api/users': three }, threeRows, { modal: 'users.coins[u2]' }),
  rowPages('ById', { '/api/users': three }, threeRows, { found: 'users.coins[u2]' }),
  rowPages('Rivals', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'their-u2': 'users.coins[u2]', 'your-u2': 'users.coins[u1]', 'your-u3': 'users.coins[u1]' }),
  rowPages('Friends', { '/api/users': three, '/api/friends': [{ id: 'f1', friendId: 'u2' }] }, [...threeRows, ...row('friends', 'f1', { friend_id: 'u2' }, '/api/friends')], { 'fr-f1': 'users.coins[u2]' }),
  rowPages('Selector', { '/api/users': three }, threeRows, { 'sel-u2': 'users.coins[u2]' }),
  rowPages('Shop2', { '/api/me': ali }, myRow, { bal: 'users.coins[u1]', left: 'no cell', fix: 'no cell' }),
  rowPages('TeamPage', { '/api/users': three }, threeRows, { 't-u2': 'users.coins[u2]' }),
  rowPages('Generic', { '/api/me': ali, '/api/users': three }, [...myRow, ...threeRows], { 'g-u2': 'users.coins[u2]' }),
  rowPages('Counts', { '/api/orders3': [{ id: 7, no: 12, lines: Array.from({ length: 12 }, (_, i) => ({ id: 100 + i })) }] }, row('orders', 7, { no: 12 }, '/api/orders3'), { 'no-7': 'orders.no[7]', 'len-7': 'no cell' }),
  rowPages('OrderCards', { '/api/me': ali, '/api/orders4': [{ id: 'u1', user: three[1] }] }, [...myRow, ...row('orders', 'u1', {}, '/api/orders4'), ...rows('users', [three[1]], '/api/orders4')], { 'p-u1': 'users.coins[u2]' }),
];

// ---- apps.jsx
const app = pages('apps');
const us = [{ id: 1, name: 'Ali', coins: 100 }, { id: 2, name: 'Bora', coins: 100 }, { id: 3, name: 'Can', coins: 40 }];
const usRows = rows('users', us, '/api/users'), meRows = rows('users', [us[0]], '/api/me');
const todos = [{ id: 1, title: 'Milk', done: false, minutes: 15 }, { id: 2, title: 'Bread', done: false, minutes: 15 }, { id: 3, title: 'Post', done: true, minutes: 30 }];
const products = [{ id: 1, name: 'Pen', price: 15, stock: 12, category: 'desk' }, { id: 2, name: 'Mug', price: 15, stock: 12, category: 'home' }, { id: 3, name: 'Lamp', price: 60, stock: 33, category: 'home' }];
const productRows = rows('products', products, '/api/products');
const orders = [{ id: 1, userId: 2, status: 'paid', total: 45 }, { id: 2, userId: 3, status: 'paid', total: 100 }, { id: 3, userId: 1, status: 'open', total: 45 }];
const bigger = orders.map((order) => (order.id === 1 ? { ...order, total: 100 } : order));
const cart = { items: [{ id: 11, productId: 2, name: 'Mug', price: 15, quantity: 12 }, { id: 12, productId: 1, name: 'Pen', price: 15, quantity: 1 }] };
const cartRows = [...cart.items.flatMap(({ id, productId, quantity }) => row('cart_items', id, { product_id: productId, quantity }, '/api/cart')),
  ...row('products', 2, { name: 'Mug', price: 15 }, '/api/cart'), ...row('products', 1, { name: 'Pen', price: 15 }, '/api/cart')];
const comments = [{ id: 1, text: 'Hi', likes: 14, author: { id: 2, name: 'Bora' } }, { id: 2, text: 'Yo', likes: 14, author: { id: 1, name: 'Ali' } }];
const apps = [
  app('Todos', { '/api/todos': todos }, rows('todos', todos, '/api/todos'), { left: 'no cell', 'prio-1': 'todos.minutes[1]', 'prio-2': 'todos.minutes[2]', 'prio-3': 'todos.minutes[3]' }),
  app('Store', { '/api/products': products, '/api/cart': cart }, [...productRows, ...cartRows],
    { 'price-1': 'products.price[1]', 'price-2': 'products.price[2]', 'price-3': 'products.price[3]', 'stock-1': 'products.stock[1]', 'stock-2': 'products.stock[2]',
      'qty-11': 'cart_items.quantity[11]', 'line-12': 'computed', 'line-11': 'computed', count: 'computed', total: 'computed' }),
  app('OrdersTable', { '/api/orders': orders, '/api/users': us }, [...rows('orders', orders, '/api/orders'), ...usRows],
    { 'buyer-1': 'users.coins[2]', 'buyer-2': 'users.coins[3]', 'buyer-3': 'users.coins[1]', 'status-1': 'orders.status[1]', 'status-2': 'orders.status[2]',
      'sum-1': 'orders.total[1]', 'sum-2': 'orders.total[2]', 'sum-3': 'orders.total[3]' }),
  app('Users2', { '/api/users': us }, usRows, { 'coins-1': 'users.coins[1]', 'coins-2': 'users.coins[2]', 'coins-3': 'users.coins[3]' }),
  app('Dashboard2', { '/api/stats': { users: 40, revenue: 190 }, '/api/me': us[0], '/api/orders': bigger }, [...meRows, ...rows('orders', bigger, '/api/orders'), ...rows('users', [us[2]], '/api/users')],
    { 's-users': 'computed', 's-coins': 'users.coins[1]', 's-orders': 'no cell', 's-last': 'orders.total[1]' }),
  app('Leaders', { '/api/me': us[0], '/api/users': us }, [...meRows, ...usRows], { own: 'users.coins[1]', 'score-1': 'users.coins[1]', 'score-2': 'users.coins[2]', 'score-3': 'users.coins[3]', 'rank-2': 'no cell' }),
  app('AdminTable', { '/api/users': us }, usRows, { 'cell-1-coins': 'users.coins[1]', 'cell-2-coins': 'users.coins[2]', 'cell-3-coins': 'users.coins[3]', 'cell-2-name': 'users.name[2]' }),
  app('MasterDetail', { '/api/users': us }, usRows, { detail: 'users.coins[2]' }),
  app('MasterMe', { '/api/me': us[0], '/api/users': us }, [...meRows, ...usRows], { chosen: 'users.coins[2]', self: 'users.coins[1]' }),
  app('Grouped', { '/api/products': products }, productRows, { 'n-home': 'no cell', 'g-1': 'products.stock[1]', 'g-2': 'products.stock[2]', 'g-3': 'products.stock[3]' }),
  app('TeamList', { '/api/me': us[0], '/api/team': [{ title: 'Lead', userId: 2 }, { title: 'Dev', userId: 3 }], '/api/users/2': us[1], '/api/users/3': us[2] },
    [...meRows, ...rows('users', [us[1]], '/api/users/2'), ...rows('users', [us[2]], '/api/users/3')], { 'bare-2': 'users.coins[2]', 'bare-3': 'users.coins[3]' }),
  app('StoreApp', { '/api/me': us[0] }, meRows, { 'store-coins': 'users.coins[1]', 'store-bare': 'users.coins[1]' }),
  app('Inventory', { '/api/products': products }, productRows, { 'inv-1': 'products.stock[1]', 'inv-2': 'products.stock[2]', status: 'no cell' }),
  app('Thread', { '/api/comments': comments }, [...rows('comments', comments, '/api/comments'), ...rows('users', [comments[0].author, comments[1].author], '/api/comments')],
    { 'who-1': 'users.name[2]', 'who-2': 'users.name[1]', 'likes-1': 'comments.likes[1]', 'likes-2': 'comments.likes[2]' }),
];

// ---- joins.jsx
const join = pages('joins');
const columns = [{ id: 1, title: 'Todo', limit: 20 }, { id: 2, title: 'Doing', limit: 20 }];
const tasks = [{ id: 1, title: 'A', columnId: 2, points: 13 }, { id: 2, title: 'B', columnId: 1, points: 13 }, { id: 3, title: 'C', columnId: 2, points: 13 }, { id: 4, title: 'D', columnId: 1, points: 21 }];
const invoice = { id: 5, number: 'INV-5', total: 90, lines: [{ id: 51, name: 'Pen', quantity: 12, price: 45 }, { id: 52, name: 'Mug', quantity: 12, price: 30 }] };
const rooms = [{ id: 1, name: 'R1' }, { id: 2, name: 'R2' }], slots = [{ id: 1, at: '9' }, { id: 2, at: '10' }];
const bookings = [{ id: 1, roomId: 1, slotId: 2, people: 12 }, { id: 2, roomId: 2, slotId: 1, people: 12 }, { id: 3, roomId: 2, slotId: 2, people: 30 }];
const lampShop = { id: 1, name: 'Lamp', price: 40, stock: 50 }, reviews = [{ id: 1, text: 'ok', points: 40 }, { id: 2, text: 'good', points: 60 }];
const transfers = [{ id: 1, amount: 100, from: us[1], to: us[0] }, { id: 2, amount: 25, from: us[2], to: us[1] }];
const teams = [{ id: 1, name: 'Red', score: 50, players: [{ id: 2, name: 'Eda', score: 50 }, { id: 3, name: 'Fik', score: 11 }] }, { id: 2, name: 'Blue', score: 61, players: [{ id: 1, name: 'Gul', score: 50 }] }];
const posts = [{ id: 1, title: 'x', likes: 14 }, { id: 2, title: 'y', likes: 14 }], notes = [{ id: 1, text: 'a', read: false, minutes: 100 }, { id: 2, text: 'b', read: true, minutes: 15 }];
const setting = (name) => {
  const key = { key: name };
  return Object.entries({ key: name, value: '50' }).map(([column, value]) => read('settings', key, column, value, 'GET /api/settings'));
};
const board = [...rows('columns', columns, '/api/columns'), ...rows('tasks', tasks, '/api/tasks')];
const joins = [
  join('ServerProps', { '/api/users': us, '/api/me': us[0] }, [...meRows, ...usRows], { bal: 'users.coins[1]', 'uc-1': 'users.coins[1]', 'uc-2': 'users.coins[2]', 'uc-3': 'users.coins[3]' }),
  join('Board', { '/api/columns': columns, '/api/tasks': tasks }, board,
    { 'pt-1': 'tasks.points[1]', 'pt-2': 'tasks.points[2]', 'pt-3': 'tasks.points[3]', 'pt-4': 'tasks.points[4]', 'cnt-1': 'no cell', 'lim-1': 'columns.limit[1]', 'lim-2': 'columns.limit[2]' }),
  join('BoardInline', { '/api/columns': columns, '/api/tasks': tasks }, board, { 'pi-1': 'tasks.points[1]', 'pi-2': 'tasks.points[2]', 'pi-3': 'tasks.points[3]', 'pi-4': 'tasks.points[4]' }),
  join('Invoice', { '/api/invoice': invoice }, [...rows('invoices', [invoice], '/api/invoice'), ...rows('lines', invoice.lines, '/api/invoice')],
    { no: 'invoices.number[5]', 'q-51': 'lines.quantity[51]', 'q-52': 'lines.quantity[52]', 'p-51': 'lines.price[51]', tot: 'invoices.total[5]' }),
  join('Matrix', { '/api/rooms': rooms, '/api/slots': slots, '/api/bookings': bookings }, [...rows('rooms', rooms, '/api/rooms'), ...rows('slots', slots, '/api/slots'), ...rows('bookings', bookings, '/api/bookings')],
    { 'm-1-2': 'bookings.people[1]', 'm-2-1': 'bookings.people[2]', 'm-2-2': 'bookings.people[3]' }),
  join('ProductPage', { '/api/product': lampShop, '/api/reviews': reviews }, [...rows('products', [lampShop], '/api/product'), ...rows('reviews', reviews, '/api/reviews')],
    { pp: 'products.price[1]', ps: 'products.stock[1]', avg: 'computed', 'rv-1': 'reviews.points[1]', 'rv-2': 'reviews.points[2]' }),
  join('Transfers', { '/api/transfers': transfers }, [...rows('transfers', transfers, '/api/transfers'), ...rows('users', us, '/api/transfers')],
    { 'from-1': 'users.coins[2]', 'to-1': 'users.coins[1]', 'amt-1': 'transfers.amount[1]', 'from-2': 'users.coins[3]', 'to-2': 'users.coins[2]', 'amt-2': 'transfers.amount[2]' }),
  join('Teams', { '/api/teams': teams }, [...rows('teams', teams, '/api/teams'), ...teams.flatMap((team) => rows('players', team.players, '/api/teams'))],
    { 'tm-1': 'teams.score[1]', 'tm-2': 'teams.score[2]', 'ch-Eda': 'players.score[2]', 'ch-Fik': 'players.score[3]', 'ch-Gul': 'players.score[1]' }),
  join('AppAuth', { '/api/me': us[0], '/api/users': us }, [...meRows, ...usRows], { head: 'users.coins[1]', 'gf-2': 'users.coins[2]', 'gf-3': 'users.coins[3]' }),
  join('QueryApp', { '/api/me': us[0], '/api/feed': { items: posts, next: null } }, [...meRows, ...rows('posts', posts, '/api/feed')], { qme: 'users.coins[1]', 'lk-1': 'posts.likes[1]', 'lk-2': 'posts.likes[2]' }),
  join('Settings', { '/api/settings': [{ key: 'limit', value: '50' }, { key: 'size', value: '50' }] }, [...setting('limit'), ...setting('size')], { 'st-limit': 'settings.value[limit]', 'st-size': 'settings.value[size]' }),
  join('Bell', { '/api/notes': notes, '/api/me': us[0] }, [...meRows, ...rows('notes', notes, '/api/notes')],
    { unread: 'no cell', mycoins: 'users.coins[1]', 'nt-1': 'notes.minutes[1]', 'nt-2': 'notes.minutes[2]' }),
];

// ---- last.jsx
const last = pages('last');
const ada = { id: 1, name: 'Ada', points: 12 }, habits = [{ id: 1, title: 'Run', streak: 12, goal: 30 }, { id: 2, title: 'Read', streak: 30, goal: 30 }, { id: 3, title: 'Code', streak: 3, goal: 12 }];
const talks = [{ id: 1, name: 'Ops', unread: 14, members: 25 }, { id: 2, name: 'Dev', unread: 25, members: 14 }, { id: 3, name: 'HR', unread: 14, members: 40 }], messages = [{ id: 1, text: 'a', likes: 14 }, { id: 2, text: 'b', likes: 25 }];
const poll = { id: 11, question: 'Next?', days: 30, options: [{ id: 21, label: 'A', votes: 30 }, { id: 22, label: 'B', votes: 50 }, { id: 23, label: 'C', votes: 40 }] };
const halls = [{ id: 1, name: 'Oak', capacity: 18, floor: 2, price: 80 }, { id: 2, name: 'Elm', capacity: 12, floor: 18, price: 120 }, { id: 3, name: 'Fir', capacity: 18, floor: 12, price: 80 }];
const account = { id: 1, plan: 'Free', fileLimit: 12, storageLimit: 100 }, files = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `f${i}`, size: i === 0 ? 60 : i === 1 ? 40 : 0 }));
const order = { id: 45, shipping: 15, total: 90, customer: { id: 7, name: 'Ada', credits: 15 },
  items: [{ id: 1, quantity: 2, product: { id: 15, name: 'Cup', price: 15 } }, { id: 2, quantity: 15, product: { id: 7, name: 'Pen', price: 3 } }] };
const post = { id: 3, slug: 'a', title: 'Hi', words: 2400, views: 320, author: { id: 3, name: 'Ada', followers: 320 } };
const more = [{ id: 4, slug: 'b', title: 'B', views: 320 }, { id: 5, slug: 'c', title: 'C', views: 12 }, { id: 6, slug: 'd', title: 'D', views: 9 }];
const basket = [{ id: 1, title: 'A', qty: 10, price: 25 }, { id: 2, title: 'B', qty: 25, price: 10 }, { id: 3, title: 'C', qty: 10, price: 25 }], prefs = { id: 1, pageSize: 50, retention: 50, emails: true };
const top = [{ id: 9, name: 'Al', score: 88 }, { id: 4, name: 'Bo', score: 88 }, { id: 2, name: 'Cy', score: 61 }, { id: 7, name: 'Di', score: 61 }], myself = { id: 7, name: 'Di', rank: 88, score: 61 };
const staff = [{ id: 1, name: 'Al', age: 31, days: 14 }, { id: 2, name: 'Bo', age: 44, days: 31 }, { id: 3, name: 'Cy', age: 31, days: 14 }];
const recent = [{ id: 17, email: 'a', ordersCount: 17 }, { id: 18, email: 'b', ordersCount: 3 }, { id: 19, email: 'c', ordersCount: 17 }];
const thread = { users: [{ id: 1, name: 'Al', reputation: 75 }, { id: 2, name: 'Bo', reputation: 75 }], comments: [{ id: 1, userId: 2, text: 'x', votes: 75 }, { id: 2, userId: 1, text: 'y', votes: 4 }, { id: 3, userId: 2, text: 'z', votes: 12 }] };
const shirt = { id: 1, name: 'Tee', variants: [{ id: 1, size: 'S', stock: 24, price: 24 }, { id: 2, size: 'M', stock: 24, price: 30 }] };
const lastPages = [
  last('Habits', { '/api/me': ada, '/api/habits': habits }, [...rows('users', [ada], '/api/me'), ...rows('habits', habits, '/api/habits')],
    { pts: 'users.points[1]', done: 'no cell', all: 'no cell', 'str-1': 'habits.streak[1]', 'str-2': 'habits.streak[2]', 'goal-1': 'habits.goal[1]', 'goal-3': 'habits.goal[3]', 'str-3': 'habits.streak[3]' }),
  last('Chat', { '/api/conversations': talks, '/api/messages': messages }, [...rows('conversations', talks, '/api/conversations'), ...rows('messages', messages, '/api/messages')],
    { tot: 'no cell', 'un-Ops': 'conversations.unread[1]', 'un-Dev': 'conversations.unread[2]', 'un-HR': 'conversations.unread[3]', cur: 'conversations.members[2]', 'lk-1': 'messages.likes[1]', 'lk-2': 'messages.likes[2]' }),
  last('Poll', { '/api/poll': poll }, [...rows('polls', [poll], '/api/poll'), ...rows('options', poll.options, '/api/poll')],
    { 'n-21': 'no cell', 'v-21': 'options.votes[21]', 'v-22': 'options.votes[22]', 'p-21': 'no cell', total: 'no cell', days: 'polls.days[11]' }),
  last('Rooms', { '/api/rooms2': halls }, rows('rooms', halls, '/api/rooms2'),
    { guests: 'no cell', 'cap-1': 'rooms.capacity[1]', 'cap-2': 'rooms.capacity[2]', 'cap-3': 'rooms.capacity[3]', fits: 'rooms.capacity[3]', floor: 'rooms.floor[3]', price: 'rooms.price[3]' }),
  last('Usage', { '/api/account': account, '/api/files': files }, [...rows('accounts', [account], '/api/account'), ...rows('files', files, '/api/files')],
    { used: 'no cell', lim: 'accounts.file_limit[1]', mb: 'no cell', max: 'accounts.storage_limit[1]', 'sz-1': 'files.size[1]', 'sz-2': 'files.size[2]' }),
  last('OrderPage', { '/api/order': order }, [...rows('orders', [order], '/api/order'), ...rows('users', [order.customer], '/api/order'), ...rows('order_items', order.items, '/api/order'),
    ...rows('products', order.items.map((item) => item.product), '/api/order')],
    { num: 'orders.id[45]', cred: 'users.credits[7]', ship: 'orders.shipping[45]', total: 'orders.total[45]', 'qty-1': 'order_items.quantity[1]', 'pr-1': 'products.price[15]',
      'qty-2': 'order_items.quantity[2]', 'pr-2': 'products.price[7]' }),
  last('Post', { '/api/post2': post, '/api/more': more }, [...rows('posts', [post], '/api/post2'), ...rows('users', [post.author], '/api/post2'), ...rows('posts', more, '/api/more')],
    { followers: 'users.followers[3]', views: 'posts.views[3]', min: 'no cell', 'mv-4': 'posts.views[4]', 'mv-5': 'posts.views[5]' }),
  last('CartApp', { '/api/cart': basket }, rows('cart', basket, '/api/cart'),
    { 'cq-1': 'cart.qty[1]', 'cp-1': 'cart.price[1]', 'cq-2': 'cart.qty[2]', 'cp-2': 'cart.price[2]', 'cq-3': 'cart.qty[3]', coupon: 'no cell', count: 'no cell' }),
  last('Prefs', { '/api/prefs': prefs }, rows('preferences', [prefs], '/api/prefs'), { 'pf-pageSize': 'preferences.page_size[1]', 'pf-retention': 'preferences.retention[1]', 'pf-emails': 'preferences.emails[1]' }),
  last('Leaderboard', { '/api/top': top, '/api/me2': myself }, [...rows('players', top, '/api/top'), ...rows('players', [myself], '/api/me2')],
    { 'pos-9': 'no cell', 'sc-9': 'players.score[9]', 'sc-4': 'players.score[4]', 'sc-2': 'players.score[2]', myrank: 'players.rank[7]', myscore: 'players.score[7]' }),
  last('Employees', { '/api/employees': staff }, rows('employees', staff, '/api/employees'),
    { 'age-1': 'employees.age[1]', 'age-2': 'employees.age[2]', 'age-3': 'employees.age[3]', 'days-1': 'employees.days[1]', 'days-2': 'employees.days[2]', 'days-3': 'employees.days[3]' }),
  last('Admin', { '/api/stats2': { userCount: 128, orderCount: 17, revenue: 640 }, '/api/recent': recent }, rows('users', recent, '/api/recent'),
    { 'st-users': 'computed', 'st-orders': 'computed', 'st-revenue': 'computed', 'oc-17': 'users.orders_count[17]', 'oc-18': 'users.orders_count[18]', 'oc-19': 'users.orders_count[19]' }),
  last('Thread', { '/api/thread': thread }, [...rows('users', thread.users, '/api/thread'), ...rows('comments', thread.comments, '/api/thread')],
    { n: 'no cell', 'rep-1': 'users.reputation[2]', 'up-1': 'comments.votes[1]', 'rep-2': 'users.reputation[1]', 'up-2': 'comments.votes[2]', 'rep-3': 'users.reputation[2]', 'up-3': 'comments.votes[3]' }),
  last('Variant', { '/api/shirt': shirt }, [...rows('products', [shirt], '/api/shirt'), ...rows('variants', shirt.variants, '/api/shirt')],
    { left: 'variants.stock[2]', vprice: 'variants.price[2]', qty: 'no cell', 'vs-1': 'variants.stock[1]', 'vs-2': 'variants.stock[2]' }),
];

// ---- grouped.jsx, not among the 348
const inGroups = pages('grouped');
const sold = [{ id: 'o1', customer: 'Ada', total: 3 }, { id: 'o2', customer: 'Bo', total: 46 }];
const soldLines = [{ id: 'l1', orderId: 'o1', name: 'Pen', quantity: 5 }, { id: 'l2', orderId: 'o1', name: 'Mug', quantity: 3 }, { id: 'l3', orderId: 'o2', name: 'Cup', quantity: 1 }, { id: 'l4', orderId: 'o2', name: 'Hat', quantity: 1 }];
const loaded = [5, 2, 1, 1].map((quantity, i) => ({ id: `l${i + 1}`, orderId: 'o1', name: `Item ${i}`, quantity }));
const talk = [{ id: 'p1', title: 'A', likes: 14 }, { id: 'p2', title: 'B', likes: 6 }], said = [{ id: 'm1', postId: 'p1', text: 'x', likes: 14 }, { id: 'm2', postId: 'p1', text: 'y', likes: 14 }, { id: 'm3', postId: 'p2', text: 'z', likes: 8 }];
const replies = [{ id: 'c1', parentId: null, text: 'Hi', likes: 14 }, { id: 'c2', parentId: 'c1', text: 'Yo', likes: 14 }, { id: 'c3', parentId: null, text: 'So', likes: 30 },
  { id: 'c4', parentId: 'c3', text: 'No', likes: 7 }, { id: 'c5', parentId: 'c4', text: 'Ok', likes: 30 }];
const soldPage = (page) => inGroups(page, { '/api/orders': sold, '/api/lines': soldLines }, [...rows('orders', sold, '/api/orders'), ...rows('order_lines', soldLines, '/api/lines')], 
  Object.fromEntries(soldLines.flatMap(({ id, orderId }) => [[`quantity-${id}`, `order_lines.quantity[${id}]`], [`total-${id}`, `orders.total[${orderId}]`]])));
const replyPage = (page) => inGroups(page, { '/api/comments': replies }, rows('comments', replies, '/api/comments'),
  Object.fromEntries(replies.map(({ id }) => [id, `comments.likes[${id}]`])));
export const grouped = [soldPage('OrderGroups'), soldPage('OrderLines'),
  inGroups('LoadedLines', { '/api/orders': [sold[0]], '/api/lines?order=o1': loaded }, [...rows('orders', [sold[0]], '/api/orders'), ...rows('order_lines', loaded, '/api/lines?order=o1')],
    Object.fromEntries(loaded.map(({ id }) => [`quantity-${id}`, `order_lines.quantity[${id}]`]))),
  inGroups('Posts', { '/api/posts': talk, '/api/comments': said }, [...rows('posts', talk, '/api/posts'), ...rows('comments', said, '/api/comments')],
    Object.fromEntries([...talk.map(({ id }) => [id, `posts.likes[${id}]`]), ...said.map(({ id }) => [id, `comments.likes[${id}]`])])),
  replyPage('Comments'), replyPage('CommentTree')];

const players = [['Ada', 10], ['Dev', 20], ['Cem', 20], ['Bo', 20], ['Eve', 20]].map(([name, coins], i) => ({ id: i + 1, name, coins }));
const playerPage = (page, list = players, url = '/api/players') => inGroups(page, { [url]: list }, rows('players', list, url), Object.fromEntries(list.map(({ id }) => [id, `players.coins[${id}]`])));
const squad = [{ id: 7, teamId: 1, name: 'Ada', coins: 20 }, { id: 8, teamId: 1, name: 'Bo', coins: 20 }, { id: 9, teamId: 2, name: 'Cem', coins: 5 }];
const ranked = [{ id: 2, name: 'Bo', coins: 20 }, { id: 1, name: 'Ada', coins: 20 }];
export const counting = [playerPage('RankedByServer', ranked, '/api/ranking'), playerPage('OnlyNumbers', ranked, '/api/ranking'), playerPage('WithTotal', ranked, '/api/ranking'), playerPage('WithHead', ranked, '/api/ranking'), playerPage('RankedHere'),
  { ...playerPage('RankedHere', players.map(({ id, name, coins }) => ({ id, name: `${'A name that is longer than any label can be, '.repeat(2)}${name}`, coins }))), title: 'RankedHere, long names' },
  inGroups('Teams', { '/api/members': squad }, rows('members', squad, '/api/members'), Object.fromEntries(squad.map(({ id }) => [id, `members.coins[${id}]`]))),
  { ...playerPage('Window'), truth: Object.fromEntries([3, 4, 5].map((id) => [id, `players.coins[${id}]`])) }];
const newest = [4, 1, 3, 5, 2].map((id) => players[id - 1]);
export const byId = [{ ...playerPage('Profile'), truth: { 2: 'players.coins[2]' } }, playerPage('ById'), playerPage('ByIdSorted'), { ...playerPage('ByIdSorted', newest), title: 'ByIdSorted, the newest first' }];

/** The first 117 texts: the pages the rule was made with. */
export const first = [...shapes, ...plainPages, ...ordinaryPages];
/** The other 231. */
export const rest = [...rowSet, ...apps, ...joins, ...lastPages];
