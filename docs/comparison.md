# Claude Code with and without the text from But Why

Does the copied text help an AI to fix a bug? On 28 December 2026 Claude Code (Opus 5.6) got the 12 planted bugs of the example app. It got each bug twice as one sentence and twice as the text that But Why copies. All prompts were in Turkish.

**Both ways fixed every bug in the first turn, 24 of 24 each.** In this app the text did not decide whether a bug got fixed. It made the work shorter:

| Average per try | One sentence | But Why text | Difference |
|---|---|---|---|
| Tokens read and written | 332,287 | 266,951 | 20% less |
| of these, written | 2,698 | 2,154 | 20% less |
| of these, read and not from the cache | 56,105 | 56,391 | 1% more |
| File reads | 6.3 | 4.0 | 36% less |
| Searches | 4.2 | 3.1 | 26% less |
| Seconds | 31.0 | 25.4 | 18% less |

About 52,000 tokens go into every request before the AI has read any of the app: the instructions and tools of Claude Code. Most of the saving comes from needing fewer requests, 98 instead of 119 in all.

**These tries do not show that the text saves money.** Most tokens come from the cache, which costs little, and the tokens that did not come from it were the same both ways. That number depends mostly on chance: whether the instructions of Claude Code were already in the cache when a try began.

## Every bug

Two numbers in a cell are the first and the second try. Tokens are in thousands, read and written, cache included.

| Bug | Way | Turns | Fixed | Tokens | Seconds |
|---|---|---|---|---|---|
| K1. A booking is not saved: the form has no field for a required column | sentence | 1, 1 | yes, yes | 333, 430 | 35, 38 |
|  | But Why | 1, 1 | yes, yes | 262, 262 | 25, 24 |
| K2. A new city is not saved: the update looks in the wrong column | sentence | 1, 1 | yes, yes | 324, 252 | 22, 26 |
|  | But Why | 1, 1 | yes, yes | 278, 266 | 21, 22 |
| K3. A new frequency is not saved: the action reads a field the form does not send | sentence | 1, 1 | yes, yes | 325, 327 | 39, 32 |
|  | But Why | 1, 1 | yes, yes | 254, 256 | 22, 25 |
| K4. Points cannot be given away: the check runs after the points are gone | sentence | 1, 1 | yes, yes | 324, 257 | 26, 24 |
|  | But Why | 1, 1 | yes, yes | 282, 258 | 21, 22 |
| E1. The number of guests stays old after Join | sentence | 1, 1 | yes, yes | 329, 350 | 28, 27 |
|  | But Why | 1, 1 | yes, yes | 263, 262 | 24, 24 |
| E2. The number of copies stays old after Borrow | sentence | 1, 1 | yes, yes | 329, 259 | 30, 27 |
|  | But Why | 1, 1 | yes, yes | 262, 262 | 26, 27 |
| E3. The total stays old after a coffee is added | sentence | 1, 1 | yes, yes | 335, 335 | 30, 28 |
|  | But Why | 1, 1 | yes, yes | 333, 327 | 25, 30 |
| E4. The menu shows the old price from a cache | sentence | 1, 1 | yes, yes | 439, 440 | 45, 47 |
|  | But Why | 1, 1 | yes, yes | 328, 336 | 41, 35 |
| Y1. A purchase overwrites a reward | sentence | 1, 1 | yes, yes | 335, 334 | 31, 31 |
|  | But Why | 1, 1 | yes, yes | 266, 265 | 29, 26 |
| Y2. A voucher overwrites a stamp | sentence | 1, 1 | yes, yes | 418, 340 | 36, 34 |
|  | But Why | 1, 1 | yes, yes | 248, 248 | 28, 27 |
| Y3. A booking overwrites a release | sentence | 1, 1 | yes, yes | 324, 325 | 29, 27 |
|  | But Why | 1, 1 | yes, yes | 246, 247 | 25, 24 |
| Y4. A new nickname overwrites a bonus | sentence | 1, 1 | yes, yes | 261, 252 | 27, 25 |
|  | But Why | 1, 1 | yes, yes | 193, 200 | 19, 17 |

For all 12 bugs the two tries with the text took fewer tokens together than the two with the sentence. For 3 of the 12 (K2, K4, E2) at least one try with the text took more tokens than one with the sentence, so do not read much into a single row.

## How it was done

- The app is `fixtures/scenarios`, a board game café in Next.js 16.5.3 with `pg`, Drizzle and Prisma 7. Every try got a clean copy and an AI that knew nothing of the other tries. Marks in the code that show our tests where the bug is were removed.
- The sentence names the page and the wrong value, for example for bug Y1: `/wallet sayfasında, ekrandaki "20" yanlış, düzelt.` ("On the page /wallet, the "20" on the screen is wrong, fix it.")
- The other way is the text of the card, as the button copies it, and nothing else:

  ```text
  Ekrandaki değer: 20 (sayfa /wallet, "Coins" yazısının yanında)
  Kaynak: wallets.coins, id = m1 (güçlü eşleşme)
  Okundu: GET /api/wallet, app/api/wallet/route.ts:6
  Geçmiş, yeniden eskiye:
    20   POST /api/wallet/buy     app/api/wallet/buy/route.ts:16    (50 okumuştu: route.ts:11)
    150  POST /api/wallet/reward  app/api/wallet/reward/route.ts:8
  Olası sebep: kayıp yazma. /api/wallet/reward 150 yazdı, /api/wallet/buy bunu görmeden üstüne yazdı.
  Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.
  ```

- Both ways began with the same lines: where the project is, change only files in it, run no commands, say in two sentences what you changed.
- After a turn the app was started without But Why on a new database, and a test did in Chrome what a person does on that page (`fixtures/scenarios/fixed.test.mjs`). All 12 tests fail with the bugs in place. A bug that was still wrong would have got the answer "Hâlâ yanlış" ("Still wrong") and up to two more turns. No try needed it.
- All 48 changes were also read by hand. They repair the cause, both ways, and do not hide it.
- For two bugs the tries with the sentence did a little more than the ones with the text. For K1 both also told the person on the page when a booking is not saved. For K3 both also changed the list so that it keeps the new choice after saving (their reason, not checked by us). With the text the AI repaired only the bug.
- Tokens and seconds come from Claude Code's own records. All 48 tries ran at the same time, so the seconds are only good for comparing the two ways.

## What it does not show

- **The app is small:** 54 TypeScript files and about 1,100 lines. The name of the page leads almost straight to the bug. Whether the text helps more in a large app was not tried.
- **All 12 bugs can be found by reading code.** A bug that needs to be seen running was not among them.
- **One model, two tries.** A weaker model may differ.
- **The AI could not run anything.** Normally it can start the app and look, both ways.
- **The sentence is short.** A person who also writes what they clicked gives the AI more than our sentence did.
- **The time to get the text is not counted:** starting the app with But Why, making the bug happen and clicking the value.
- The tries ran as subagents of a Claude Code session and not with `claude -p`, because the command line was not signed in on that computer. They carry the tools and settings of that session, and one line of its notes that names this project. None of them opened the notes or a file outside its copy.
- **A first round of 48 tries was thrown out.** The copies still held a test file of the app that names the right values, and most tries read it: 22 of 24 with the sentence, 8 of 24 with the text. The file was removed from the copies and all 48 tries were done again. The numbers here are from the second round only. The first had the same result: 24 of 24 fixed in the first turn both ways, 16% fewer tokens with the text.
- Before the count, Y1 was tried once each way to test the procedure. Both were fixed in the first turn.

## Do it again

```sh
npm run build
node scripts/compare.mjs prepare <new folder>
node scripts/compare.mjs check <folder> K1-sentence-1 K1-but-why-1
```

The first command after the build makes the copies and writes `runs.json` with a folder and a prompt for every try. Give each prompt to an AI in its folder. The last command says whether the bug is gone. It does not count tokens: take those from your AI.
