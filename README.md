# IB1T drawdown

A dashboard and calculator for a monthly drawdown plan: sell a growth holding (IB1T, the iShares Bitcoin ETP) up a ladder of limit orders, with a cash holding (CSH2) as the buffer and the final spend-down.

It works out each monthly decision under the plan's rules, gives the order ticket, keeps your history, and remembers what you did last. It is a calculator for your own rules. It gives no advice and places no orders.

## Privacy

**Your numbers never go into this repository and never leave your browser.**

- The dashboard keeps your plan, decisions, checklists, scenarios and activity log in your browser's own storage (`localStorage`) for the site address you open it on.
- The page cannot connect anywhere. `index.html` sets a Content Security Policy with `connect-src 'none'`, loads no outside fonts, scripts or analytics, and sends no referrer.
- Anyone else who opens the same site gets their own empty dashboard. They cannot see yours.
- You can encrypt what is stored with a passphrase (AES-GCM, key derived with PBKDF2-SHA256, 310,000 rounds). The passphrase is kept in memory only. The dashboard locks after 15 minutes without use.
- **Backups:** Settings → "Your data and privacy" saves everything as one file, encrypted with a passphrase if you give one. Restore it in any browser to carry on. The browser can clear site data, so keep a backup.
- Personal files for the command-line scripts (`config.json`, `overrides.json`, `what-if*`, `DECISION.md`, backups) and Claude session files (`CLAUDE.md`, `.claude/`) are in `.gitignore`.

One caveat: every GitHub Pages site under `<user>.github.io` shares one browser origin, so another Pages site of the same account could read this one's storage. Setting a passphrase covers that. So does a custom domain.

## Using the dashboard

1. Open the site. First time: **Enter my plan**, giving at least the monthly amount and entry price. Shares and the cash buffer are sized for you unless you enter them.
2. The **Dashboard** shows where you are (set your plan, buy, place your sell orders, monthly decisions). Before you buy it shows what to buy, sized at the latest price: the IB1T shares, the CSH2 amount and the total, with your own entry conditions as a checklist and the first sell orders.
3. On the day you buy, record the date, real price, shares and cash in the form on the Dashboard. It then shows the sell orders to place. Until the first decision is confirmed you can clear the purchase.
4. On the 1st of each month **This month** shows the action, the pot state and the new ticket. The prices come from the price file. Check which orders really filled, enter your real CSH2 balance if you like, tick off the checklist, then **Confirm**. Confirming locks the figures, so later price corrections or setting changes do not rewrite what you did.
5. **What-if** simulates thousands of history-shaped bitcoin price paths around a power-law trend, under a story you build from five parts (tight money, a crash, a rescue, AI disinflation, the 4-year cycle) in any mix, and shows how often your rules pay every month. A slider then shows, for any certainty you choose, how much less to take, how much more CSH2 to hold, or how gentle a ladder step would get you there. It also runs steady price paths, works out the break-even monthly rise, and compares saved alternative plans.
6. **History** lists every decision and an activity log. **Settings** holds the plan and your data: passphrase, backup, restore and erase. **How it works** explains the rules.

## The rules

1. **Rung 1 filled.** Withdraw the monthly amount from the proceeds. Anything over goes to CSH2.
2. **No fill.** Leave IB1T alone and sell the monthly amount of CSH2. The missed amount is stacked onto next month's rung, one step higher.
3. **Several rungs filled.** Withdraw the monthly amount and move the rest into CSH2. Months sold early are later paid from CSH2 and are not misses.
4. **Buffer empty.** If CSH2 cannot cover the month and no rung filled, sell enough IB1T at the month-end price to make up the difference.
5. **IB1T left when the ladder ends.** One order for all remaining shares follows the ladder up each month.
6. **Phase 2.** Sell the monthly amount of CSH2 until the last payment.

Rung `k` is at `entry price × (1 + step)^k`, rounded to 4 decimal places. Orders are whole shares, rounded up. Each decision is made on the 1st and judges the month before; in the purchase month only the high after the purchase date counts.

## Files

| File | Purpose |
|---|---|
| `index.html`, `styles.css`, `app.js` | The dashboard. Plain HTML, CSS and JavaScript, no build step |
| `engine.js` | The rules as pure functions, shared by the dashboard and the scripts |
| `model.js`, `data/model-params.js` | The price model's core and its fitted figures, shared by the What-if tab and `model/stress.mjs` |
| `storage.js` | Browser storage, encryption, backups |
| `data/prices.json`, `data/prices.js` | Daily IB1T high, low and close in pounds (public market data). Real London quotes where available; other days worked out from bitcoin and listed under `derived` |
| `data/btc-history.json` | Bitcoin in dollars since 2011 and the pound against the dollar, for the price model |
| `config.example.json`, `overrides.example.json` | Examples for the command-line scripts |
| `scripts/fetch-prices.mjs` | Daily IB1T prices. Tries Yahoo's unofficial feed for real quotes; when it refuses, works the day out from Bitstamp's BTC/GBP half-hour prices during London hours (08:00 to 16:30, no weekends or bank holidays) times the bitcoin each share holds, with Coinbase as the backup. Checked against real quotes: within about 0.1% to 0.4%. A real quote always replaces a worked-out day |
| `model/` | The price model: `history.mjs` (fetch history), `fit.mjs` (power-law fit), `stress.mjs` (runs the rules over them), `scenarios.json` (inputs). See `docs/price-model.md` |
| `scripts/decide.mjs` | Replays every finished month and writes `DECISION.md` (gitignored) |
| `scripts/month-summary.mjs` | Last month's prices for the reminder issue |
| `.github/workflows/prices.yml` | Weekdays 17:20 UTC: test, fetch prices, commit |
| `.github/workflows/monthly.yml` | 1st of the month 07:40 UTC: test, fetch, open a reminder issue with public prices only |
| `test/` | Rule, storage, price-source and model tests. `*.local.test.mjs` files are gitignored for checks against your real numbers |

## Commands

Node 20 or later, no packages.

```sh
node --test                                  # tests
node scripts/fetch-prices.mjs                # update prices
python3 -m http.server 8000                  # then open http://localhost:8000
cp config.example.json config.json           # your numbers, gitignored
node scripts/decide.mjs                      # writes DECISION.md
node scripts/decide.mjs --backup ~/Downloads/ib1t-backup-2027-01-01.json --stdout
node scripts/decide.mjs --today 2027-03-01 --config what-if.json --out what-if.md
node model/history.mjs                        # refresh bitcoin history for the model
node model/stress.mjs                         # stress test, writes stress.md (gitignored)
node model/stress.mjs --check                 # test the price model against 2021-2026
```

The price model, every input and the checks are explained in [docs/price-model.md](docs/price-model.md).

Open the dashboard through a web address: GitHub Pages, or the local server above. Encryption needs an `https://` or `localhost` address. Opening `index.html` straight from disk has not been tested.

## Publishing

Push to GitHub, then Settings, Pages, deploy from the `main` branch root. Because no personal numbers are in the repository, a public repository is safe. Settings, Actions, General, Workflow permissions must be "Read and write" for the price workflow to commit.
