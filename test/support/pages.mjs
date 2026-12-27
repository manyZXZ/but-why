/**
 * The 18 pages of fixtures/scenarios: what a person does there, every value that can then be seen, from the top of the page down, and the
 * database cell it came from. `null`: it comes from no single cell, so any cell that is named for it is wrong.
 *
 * `last`: why the last action saved nothing, and the line that shows it. `cause`: what the card of a value should say, with the lines
 * of code behind it, and `cached` if it should say that the value may have come from a cache. Everything without one is healthy: a
 * diagnosis there is wrong.
 */
const cell = (table, id, column) => ({ table, id, column });
const of = (table, id) => (column) => cell(table, id, column);

const answered = (page, ...requests) => Promise.all(requests.map((line) => page.waitForResponse((response) =>
  `${response.request().method()} ${new URL(response.url()).pathname}` === line)));

/** Clicks a button and waits for the answers to the requests that follow. */
async function press(page, name, ...requests) {
  const answers = answered(page, ...requests);
  await page.getByRole('button', { name, exact: true }).first().click();
  await answers;
}

/**
 * Clicks the first button, and the second one while the first request is still at work: it has read `table`, and what it waits for
 * takes 1.5 seconds.
 */
async function pressBoth(page, { sql }, table, [first, ...firstRequests], [second, ...secondRequests]) {
  const answers = answered(page, ...firstRequests, ...secondRequests);
  answers.catch(() => {});
  const { rows: [{ now }] } = await sql('SELECT clock_timestamp()::text AS now');
  await page.getByRole('button', { name: first, exact: true }).click();
  for (const end = Date.now() + 10_000; ;) {
    const { rows } = await sql(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND query_start > $1 AND state = 'idle' AND query ILIKE '%select%' || $2 || '%'`, [now, table]);
    if (rows.length) break;
    if (Date.now() > end) throw new Error(`"${first}" did not read ${table}`);
  }
  await page.getByRole('button', { name: second, exact: true }).click();
  await answers;
}

const file = (name) => `app/api/${name}/route.ts`;
const booking = [1, 2, 3].map((id) => of('bookings', id)), event = [1, 2].map((id) => of('events', id)), game = [1, 2, 3].map((id) => of('games', id));
const item = [1, 2].map((id) => of('menu_items', id)), product = [1, 2].map((id) => of('cart_items', id)), score = ['s1', 's2', 's3'].map((id) => of('scores', id));
const points = ['m1', 'm2'].map((id) => of('point_balances', id));
const [member, subscription, tab, wallet, card, show, account, jar, invoice, feedback] = [['members', 'm1'], ['subscriptions', 'm1'], ['tabs', 't4'],
  ['wallets', 'm1'], ['stamp_cards', 'c1'], ['shows', 'quiz'], ['accounts', 'm1'], ['jars', 'tips'], ['invoices', 'inv-204'], ['feedback', 1]].map(([table, id]) => of(table, id));

export const pages = [
  { no: 'K1', with: 'Drizzle', path: '/bookings',
    async use(page) {
      await page.getByPlaceholder('Your name').fill('Dora');
      await page.locator('[name=day]').fill('2027-01-10');
      await press(page, 'Book', 'POST /api/bookings', 'GET /api/bookings');
    },
    values: [['3', null], ['Ada', booking[0]('guest')], ['2027-01-08', booking[0]('day')], ['4', booking[0]('seats')],
      ['Bruno', booking[1]('guest')], ['2027-01-09', booking[1]('day')], ['2', booking[1]('seats')],
      ['Cleo', booking[2]('guest')], ['2027-01-09', booking[2]('day')], ['6', booking[2]('seats')]],
    last: { reason: 'error', at: [file('bookings'), 'WRITE:booking'] } },

  { no: 'K2', with: 'Prisma', path: '/profile',
    async use(page) {
      await page.getByLabel('City').fill('York');
      await press(page, 'Save', 'POST /api/profile', 'GET /api/profile');
      await page.getByText('Saved', { exact: true }).waitFor();
    },
    values: [['Ada Lovell', member('name')], ['Leeds', member('city')]],
    last: { reason: 'zero-rows', at: [file('profile'), 'WRITE:profile'] } },

  { no: 'K3', with: 'SQL', path: '/settings',
    async use(page) {
      await page.getByLabel('Frequency').selectOption('daily');
      await press(page, 'Save', 'POST /settings');
    },
    values: [['ada@example.com', subscription('email')], ['weekly', subscription('digest')]],
    last: { reason: 'zero-rows', at: ['app/settings/actions.ts', 'WRITE:digest'] } },

  { no: 'K4', with: 'Prisma', path: '/gift',
    async use(page) {
      await press(page, 'Send to Bruno', 'POST /api/gift', 'GET /api/gift');
      await page.getByText('Not enough points').waitFor();
    },
    values: [['Ada', points[0]('name')], ['100', points[0]('points')], ['Bruno', points[1]('name')], ['40', points[1]('points')]],
    last: { reason: 'error', at: [file('gift'), 'WRITE:gift-debit'] } },

  { no: 'E1', with: 'Drizzle', path: '/events',
    async use(page) {
      await press(page, 'Join', 'POST /api/events/1/join');
      await page.getByRole('button', { name: "You're in" }).waitFor();
    },
    values: [['Catan night', event[0]('title')],
      ['7', event[0]('going'), { stale: [file('events/[id]/join'), 'WRITE:join'], read: ['app/events/page.tsx', 'READ:events'] }],
      ['Co-op Sunday', event[1]('title')], ['3', event[1]('going')]] },

  { no: 'E2', with: 'Prisma', path: '/library',
    async use(page) {
      await press(page, 'Borrow', 'POST /api/games/1/borrow', 'GET /api/games');
      await page.locator('button:disabled').waitFor({ state: 'detached' });
    },
    values: [['Azul', game[0]('title')],
      ['3', game[0]('copies'), { stale: [file('games/[id]/borrow'), 'WRITE:borrow'], read: [file('games'), 'READ:games'] }],
      ['Carcassonne', game[1]('title')], ['5', game[1]('copies')], ['Wingspan', game[2]('title')], ['2', game[2]('copies')]] },

  { no: 'E3', with: 'SQL', path: '/tab',
    async use(page) {
      await press(page, 'Add a coffee', 'POST /api/tab');
      await page.getByText('Coffee added to the tab').waitFor();
    },
    values: [['Table 4', tab('table_name')],
      ['2', tab('cups'), { stale: [file('tab'), 'WRITE:tab'], read: [file('tab'), 'READ:tab'] }],
      ['€6.40', tab('total_cents'), { stale: [file('tab'), 'WRITE:tab'], read: [file('tab'), 'READ:tab'] }]] },

  { no: 'E4', with: 'Drizzle', path: '/menu',
    async use(page) {
      await page.getByLabel('New price of Flat white').fill('3.50');
      await page.getByRole('button', { name: 'Save' }).first().click();
      await page.getByText('Price saved.').waitFor();
    },
    values: [['Flat white', item[0]('name')],
      ['€3.20', item[0]('price_cents'), { stale: [file('menu'), 'WRITE:price'], read: ['app/menu/page.tsx', 'READ:menu'], cached: true }],
      ['Cinnamon bun', item[1]('name')], ['€2.75', item[1]('price_cents')]] },

  { no: 'Y1', with: 'Drizzle', path: '/wallet',
    async use(page, app) {
      await pressBoth(page, app, 'wallets', ['Buy', 'POST /api/wallet/buy'], ['Daily reward', 'POST /api/wallet/reward']);
    },
    values: [['Ada', wallet('owner')],
      ['20', wallet('coins'), { lost: [file('wallet/buy'), 'WRITE:wallet-buy'], over: [file('wallet/reward'), 'WRITE:wallet-reward'] }]] },

  { no: 'Y2', with: 'Prisma', path: '/stamps',
    async use(page, app) {
      await pressBoth(page, app, 'stamp_cards', ['Redeem a free coffee', 'POST /api/stamps/redeem'], ['Add a stamp', 'POST /api/stamps']);
    },
    values: [['Ada', card('holder')],
      ['2', card('stamps'), { lost: [file('stamps/redeem'), 'WRITE:redeem'], over: [file('stamps'), 'WRITE:stamp'] }]] },

  { no: 'Y3', with: 'SQL', path: '/tickets',
    async use(page, app) {
      await pressBoth(page, app, 'shows', ['Book 2 seats', 'POST /api/tickets/book'], ['Release 1 seat', 'POST /api/tickets/release']);
    },
    values: [['Winter quiz night', show('title')],
      ['16', show('seats_left'), { lost: [file('tickets/book'), 'WRITE:book'], over: [file('tickets/release'), 'WRITE:release'] }]] },

  { no: 'Y4', with: 'Prisma', path: '/account',
    async use(page, app) {
      await page.getByLabel('Nickname').fill('DiceKing');
      await pressBoth(page, app, 'accounts', ['Save', 'POST /api/account'], ['Claim bonus', 'POST /api/account/bonus']);
    },
    values: [['DiceKing', account('nickname')],
      ['120', account('points'), { lost: [file('account'), 'WRITE:nickname'], over: [file('account/bonus'), 'WRITE:bonus'] }]] },

  { no: 'S1', with: 'Drizzle', path: '/leaderboard',
    async use() {},
    values: [['Ada', score[0]('name')], ['20', score[0]('coins')], ['Bruno', score[1]('name')], ['20', score[1]('coins')],
      ['Cleo', score[2]('name')], ['45', score[2]('coins')]] },

  { no: 'S2', with: 'Prisma', path: '/players',
    async use() {},
    values: Array.from({ length: 20 }, (_, n) => of('profiles', `p${n + 1}`)).flatMap((player, n) =>
      [[`Player ${n + 1}`, player('name')], [String(1 + ((n + 1) * 7) % 30), player('level')]]) },

  { no: 'S3', with: 'SQL', path: '/jar',
    async use(page) {
      const both = page.waitForResponse((response) => response.url().endsWith('/api/jar') && response.request().method() === 'GET');
      await page.getByRole('button', { name: 'Tip for both of us' }).click();
      await both;
    },
    values: [['Staff tip jar', jar('label')], ['500', jar('coins')]] },

  { no: 'S4', with: 'Drizzle', path: '/cart',
    async use(page) {
      await press(page, 'One more Dice set', 'POST /api/cart/1', 'GET /api/cart');
    },
    values: [['Dice set', product[0]('name')], ['€8.50', product[0]('price_cents')], ['3', product[0]('quantity')],
      ['Card sleeves', product[1]('name')], ['€4.00', product[1]('price_cents')], ['3', product[1]('quantity')], ['€37.50', null]] },

  { no: 'S5', with: 'Prisma', path: '/invoice',
    async use(page) {
      await page.getByLabel('Seats').fill('4');
      await press(page, 'Save', 'POST /api/invoice', 'GET /api/invoice');
    },
    // The date is written the British way, whatever the browser's language.
    values: [['inv-204', invoice('id')], ['01/12/2026', invoice('issued_on')], ['4', invoice('seats')], ['12.50', invoice('seat_price')], ['30', null]] },

  { no: 'S6', with: 'SQL', path: '/feedback',
    async use(page) {
      await page.getByPlaceholder('Your name').fill('Dora');
      await page.getByPlaceholder('Comment').fill('Great coffee');
      await press(page, 'Send', 'POST /api/feedback', 'GET /api/feedback/stats');
      await page.getByText('Statistics are not available right now.').waitFor();
    },
    values: [['Dora', feedback('author')], ['5', feedback('rating')], ['Great coffee', feedback('comment')]] },
];
