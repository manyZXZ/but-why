// What each of the 12 planted bugs should do instead: with the bugs in place all 12 fail. Run against a started app whose tables were
// just loaded from schema.sql: APP_URL=http://localhost:3000 node --test --test-name-pattern="^K1 " fixed.test.mjs
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(() => browser?.close());

const click = (page, name) => page.getByRole('button', { name, exact: true }).first().click();

/** The second button is clicked while the first one's request waits for a service that takes 1.5 seconds. */
async function clickBoth(page, first, second) {
  await click(page, first);
  await page.waitForTimeout(700);
  await click(page, second);
}

/** A fix may have added a field that has to be filled in. */
async function fillTheRest(page) {
  for (const field of await page.locator('form input:visible').all()) if (!await field.inputValue()) await field.fill('555-0199');
}

/** Opens the page, does there what a person does and expects all of this on the screen, still there after 2.5 seconds, without a reload by hand. */
function shows(name, path, act, wanted) {
  test(name, { timeout: 90_000 }, async () => {
    const context = await browser.newContext({ locale: 'en-US' });
    try {
      const page = await context.newPage(), text = () => page.locator('main').innerText().catch(() => '');
      page.setDefaultTimeout(10_000);
      await page.goto(new URL(path, process.env.APP_URL).href, { waitUntil: 'networkidle' });
      await act(page);
      const missing = async () => {
        const now = await text();
        return wanted.filter((one) => !one.test(now));
      };
      for (const end = Date.now() + 8_000; (await missing()).length && Date.now() < end;) await page.waitForTimeout(100);
      await page.waitForTimeout(2_500);
      assert.deepEqual(await missing(), [], `the page shows:\n${await text()}`);
    } finally {
      await context.close();
    }
  });
}

shows('K1 a booking is on the list', '/bookings', async (page) => {
  await page.getByPlaceholder('Your name').fill('Dora');
  await page.locator('[name=day]').fill('2027-01-10');
  await fillTheRest(page);
  await click(page, 'Book');
}, [/\(4\)/, /Dora, 2027-01-10, 2 seats/]);

shows('K2 a new city is saved', '/profile', async (page) => {
  await page.getByLabel('City').fill('York');
  await click(page, 'Save');
}, [/City:\s*York/]);

shows('K3 a new frequency is saved', '/settings', async (page) => {
  await page.getByLabel('Frequency').selectOption('daily');
  await click(page, 'Save');
}, [/Current frequency:\s*daily/]);

shows('K4 60 of 100 points can be given away', '/gift', (page) => click(page, 'Send to Bruno'), [/Ada:\s*40 points/, /Bruno:\s*100 points/]);

shows('E1 one more guest is going after Join', '/events', (page) => click(page, 'Join'), [/Catan night:\s*8 going/, /Co-op Sunday:\s*3 going/]);

shows('E2 one copy fewer is on the shelf after Borrow', '/library', (page) => click(page, 'Borrow'),
  [/Azul:\s*2 on the shelf/, /Carcassonne:\s*5 on the shelf/]);

shows('E3 a coffee is on the tab after it was added', '/tab', (page) => click(page, 'Add a coffee'), [/Coffees:\s*3\b/, /Total:\s*€9\.60/]);

shows('E4 the menu shows a new price', '/menu', async (page) => {
  await page.getByLabel('New price of Flat white').fill('3.50');
  await click(page, 'Save');
}, [/Flat white:\s*€3\.50/, /Cinnamon bun:\s*€2\.75/]);

shows('Y1 a purchase and a reward at the same time both count', '/wallet', (page) => clickBoth(page, 'Buy', 'Daily reward'), [/Coins\s*120\b/]);

shows('Y2 a voucher and a stamp at the same time both count', '/stamps', (page) => clickBoth(page, 'Redeem a free coffee', 'Add a stamp'), [/Stamps:\s*3\b/]);

shows('Y3 a booking and a release at the same time both count', '/tickets', (page) => clickBoth(page, 'Book 2 seats', 'Release 1 seat'), [/Seats left:\s*17\b/]);

shows('Y4 a new nickname and a bonus at the same time both count', '/account', async (page) => {
  await page.getByLabel('Nickname').fill('DiceKing');
  await clickBoth(page, 'Save', 'Claim bonus');
}, [/Nickname:\s*DiceKing/, /Points:\s*170\b/]);
