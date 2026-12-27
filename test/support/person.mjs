import assert from 'node:assert/strict';

/** The answer to the tool's next question on this page, and what it asked. */
async function answerTo(page, name) {
  const response = await page.waitForResponse((one) => new URL(one.url()).pathname === `/__but-why/api/${name}`);
  const answer = await response.json();
  assert.ok(!answer?.error, `The tool could not answer "${name}": ${answer?.error}`);
  return { asked: response.request().postDataJSON(), answer };
}

/** React works on the page, every request it has sent is answered and nothing changes any more. */
const settled = (page) => page.evaluate(() => new Promise((resolve) => {
  let last = null;
  const look = () => {
    const { requests } = window.__BUT_WHY_PAGE__, element = document.querySelector('main');
    const alive = element && Object.keys(element).some((key) => key.startsWith('__reactFiber$'));
    const now = alive && requests.slice(1).every(({ id }) => id !== null) ? JSON.stringify([requests.map(({ json }) => json), document.body.innerText]) : null;
    if (now !== null && now === last) return resolve();
    last = now;
    setTimeout(look, 100);
  };
  look();
}));

/** Where these texts stand on the screen, one after the other from the top of the page down. Null: one of them is not there. */
const placesOf = (page, texts) => page.evaluate((wanted) => {
  const nodes = [], walker = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let from = 0;
  const places = wanted.map((text) => {
    const ahead = nodes.slice(from), found = ahead.find(({ data }) => data.trim() === text) ?? ahead.find(({ data }) => data.includes(text));
    if (!found) return null;
    from = nodes.indexOf(found) + 1;
    const range = document.createRange(), start = found.data.indexOf(text);
    range.setStart(found, start);
    range.setEnd(found, start + text.length);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    return { left, right, top, bottom, x: (left + right) / 2, y: (top + bottom) / 2 };
  });
  return places.includes(null) ? null : places;
}, texts);

/** What the tool has drawn for the text in this place: the look of its line, or null. */
const lineAt = (page, place) => page.locator('but-why .marks i').evaluateAll((lines, text) => lines.find((line) => {
  const { left, right, bottom } = line.getBoundingClientRect(), near = (a, b) => Math.abs(a - b) <= 3;
  // A line and a frame both end where the text ends: to the left, to the right and below.
  return near(left, text.left) && near(right, text.right) && near(bottom, text.bottom);
})?.className ?? null, place);

/**
 * Opens a page in a tab of its own, does there what a person does, then holds Alt and clicks every value and the last action.
 * Returns what the tool has shown: a card for each value, the last action and all the other texts it was asked to underline.
 */
export async function visit(browser, app, { path: address, use, values }, watch = () => {}) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 1000 } });
  try {
    const page = await context.newPage();
    watch(page);
    await page.goto(app.url + address);
    assert.ok(await page.evaluate(() => !!window.__BUT_WHY_PAGE__), 'the script of the tool is on the page');
    await settled(page);
    await use(page, app);
    await settled(page);
    const wanted = values.map(([text]) => text), places = await placesOf(page, wanted);
    assert.ok(places, `the page should show ${wanted.join(', ')}, but shows:\n${await page.locator('main').innerText()}`);

    const [xray, last] = await Promise.all([answerTo(page, 'xray'), answerTo(page, 'last'), page.keyboard.down('Alt')]);
    const texts = xray.asked.items.map(({ text }, index) => ({ text, ...xray.answer[index] }));
    if (texts.some(({ kind }) => ['strong', 'weak', 'cache'].includes(kind))) await page.locator('but-why .marks i').first().waitFor();
    // The lines grow from left to right. When the page moves they are drawn again, and one that was still growing is gone.
    await page.waitForFunction(() => document.querySelector('but-why')?.shadowRoot.getAnimations().length === 0);

    const cards = [], card = page.locator('but-why .card');
    let next = 0;
    for (const [index, text] of wanted.entries()) {
      const at = texts.findIndex((one, i) => i >= next && one.text === text);
      assert.notEqual(at, -1, `the tool should look at "${text}"`);
      next = at + 1;
      texts[at].isValue = true;
      const line = await lineAt(page, places[index]);
      const [{ answer }] = await Promise.all([answerTo(page, 'card'), page.mouse.click(places[index].x, places[index].y)]);
      await card.locator('h2', { hasText: /^Why / }).waitFor();
      cards.push({ xray: texts[at], line, card: answer, text: await card.innerText() });
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
    }

    let action = null;
    const corner = page.locator('but-why .corner button');
    if (last.answer) {
      await corner.click();
      await card.waitFor();
      action = { ...last.answer, corner: await corner.innerText(), text: await card.innerText() };
      await page.keyboard.press('Escape');
    }
    await page.keyboard.up('Alt');
    return { cards, action, others: texts.filter(({ isValue }) => !isValue) };
  } finally {
    await context.close();
  }
}
