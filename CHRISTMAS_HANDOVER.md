# SatWire Christmas — handover (2026-11-22)

For the agent who continues. Read this, then `CHRISTMAS_PLAN.md` (the operator's decisions
and what is open), then the section "SatWire Christmas — gift cards" in `CLAUDE.md` (how it
works and what must never break). `CLAUDE.md`'s top sections apply to everything: this
service moves real customer money.

## Where it stands

Bitcoin gift cards on satwire.io. **Phases 1 to 4 are built, tested and deployed — and
switched off.** Nothing Christmas is reachable in production: every route answers 404.

| Phase | What | State |
|---|---|---|
| 1 | order, price, pay, hold (`gifts.js`, `gift_pricing.js`, `eur_rate.js`) | live, off |
| 2 | claim on-chain / Lightning, lock, take back (`gift_claims.js`) | live, off |
| 3 | the card by credit card (`stripe_card.js`) | live, off, and not offered until the webhook secret exists |
| 4 | shop, order page, print page, redeem page `/g`, operator page `/admin/gifts.html` | live, off |
| 5 | rehearsal on mainnet with real money | **not started — needs the operator** |

Checked on 2026-11-22: live checkout `~/webseiten/op_returner` = `main` = `a60281a`, clean;
worktree `~/sw_christmas_wt` (branch `christmas`) at the same commit, clean; container
`op_returner` up; `.env` contains none of `CHRISTMAS_ENABLED`, `GIFT_CODE_SECRET`,
`STRIPE_WEBHOOK_SECRET` (it does hold the live `STRIPE_SECRET_KEY`). `main` is **7 commits
ahead of GitHub and not pushed** — the operator has not asked for a push.

## Rules that are not negotiable

- **Never build in the live checkout.** `backend/` and `frontend/` are bind-mounted into the
  container; a changed file is loaded by the next restart, tested or not. Work on branch
  `christmas` in `~/sw_christmas_wt`.
- **A restart runs the reconcile pass and can broadcast real transactions.** Merge to
  `main` only immediately before running the suites against the live tree and restarting.
- **Never print, log or change secrets.** `.env` holds the wallet mnemonic, the admin
  password, phoenixd secrets and a **live** Stripe key. `GIFT_CODE_SECRET`, once created,
  derives every card's code: back it up like the mnemonic, never change it.
- **Read the database only from a copy** (`docker cp` into a temp directory, delete it
  afterwards), never in place.
- **Never `pkill node` on the Pi.** Other node servers run there, the container's included.
  Stop a process by its port and check its working directory first
  (`tools/christmas_demo.sh stop` does exactly that).
- **Push to GitHub only when the operator asks.**
- The hard rule of the money code: a payout or a return whose outcome is unknown is **never**
  put back to `gift_held`. It goes to a human. (`CLAUDE.md`, "Claiming and taking back".)
- The custody/legal risk was raised once and accepted. Do not raise it again. Stripe sells
  the card only, never bitcoin.

## How to work

| | |
|---|---|
| Edit | in `~/sw_christmas_wt` on the Pi (`ssh raspidenis-ts`) |
| Test | `~/sw_christmas_run_suites.sh` runs all 17 suites in `~/op_returner_tests/` against the worktree. The Christmas suite is `christmas.js`, 465 assertions. Suites live outside the repo. `operator_view.js` has 3 known, unrelated failures |
| A new suite version | park it as `~/op_returner_tests/pending/<name>.js` and run it with `SATWIRE_ROOT=~/sw_christmas_wt SATWIRE_SRC=~/sw_christmas_wt/backend/src node …`; it replaces `christmas.js` at deploy, not before (the live suite must match the live tree) |
| Prove the tests bite | `SATWIRE_SRC=~/sw_christmas_wt/backend/src python3 -u tools/christmas_mutations.py <suite.js>` — 190 reintroduced bugs, all caught. About an hour; run it in the background and do not touch `backend/src` in the worktree meanwhile. `ONLY=<substring of a name>` runs a few |
| Schema change | add to `GIFT_COLUMN_MIGRATIONS` in `schema.js`; rehearse on a copy of the production database before deploying |
| Look at the pages | `tools/christmas_demo.sh start` (throwaway copy in `~/sw_christmas_demo`, port 3999, empty database, public test mnemonic), then from the Mac `ssh -N -L 3999:localhost:3999 raspidenis-ts` and open `http://localhost:3999/christmas`. Operator page: `/admin/gifts.html`, password `demo-admin-password`. **A demo instance from 2026-11-20 is still running — stop it with `tools/christmas_demo.sh stop` when nobody needs it** |
| Deploy | commit on `christmas` (name the files; never `git add -A`) → back up the database → `git merge --ff-only christmas` in the live checkout → swap the suite in → all suites against the live tree → `docker restart op_returner` → check the log and the public URLs → roll back with `git reset --hard <old>` on any surprise. The four deploys so far used one script each; its shape is in the session transcript, and the checks it ran are listed in the commit messages |
| Browser | headless Brave does not work on the operator's Mac. The Chrome extension does; two browsers are connected, let the operator pick ("Brave Browser" last time) |

## What is left

**Needs the operator** (full list: `CHRISTMAS_PLAN.md`, "Open before the product is switched on"):

1. **Stripe webhook secret.** In the Stripe dashboard add an endpoint
   `https://satwire.io/api/webhook/stripe` for `checkout.session.completed`; put its
   `whsec_…` into `.env` as `STRIPE_WEBHOOK_SECRET`. The account is shared with Bubby —
   look at what name the Checkout page and the card statement show.
2. **The paintings.** The three motifs are SVG placeholders in `frontend/christmas/card.js`
   and in the shop. Each real painting needs its image and its own message box.
3. **Impressum, privacy notice, withdrawal terms**, and a read of every German and English
   sentence on the four pages.
4. **Which wallet to recommend** on the redeem page.
5. **Paper test:** print a card from `/admin/gifts.html` on the Brother (A5, both sides) and
   scan the QR code through a scratch-off sticker.
6. Final postage and countries; whether 25,000 sats stays the smallest gift (never confirmed).

**To build when asked:**

- **Phase 5, the rehearsal.** Switch on (`CHRISTMAS_ENABLED=true`, a `GIFT_CODE_SECRET` of
  at least 32 characters, then `docker compose up -d webapp` — a restart does not re-read
  `.env`), buy a 25,000-sat gift, and walk all four payout paths (paid on-chain or
  Lightning × claimed on-chain or Lightning), a take-back on each rail, the Stripe payment
  and its refund by hand. Watch: phoenixd's balance (Lightning at a claim needs the node to
  hold the gift), inbound-liquidity fees, how long a 2 sat/vB claim takes.
- **Kommando** (repo `NetWorthTracker`, `frontend/src/lib/satwire.ts`) does not know the
  five gift statuses; the server refuses its buttons, which is safe. `/admin/gifts.html`
  covers everything a gift needs meanwhile.
- The shop shows the server's validation messages in English on the German page.

## Decided by the building agent, not the operator — all changeable

| | |
|---|---|
| Link on a card | `https://satwire.io/g#<code>` — **permanent once a card is printed** |
| Fee reserve in the shop | Economy 2, Normal 10, Fast 30 sat/vB |
| Posted card's address | deleted 60 days after posting |
| Reminders | card unpaid after 1 day held (info); paid card unposted after 2 days (warning) |
| Stripe | cards only; a Checkout page lasts 2 hours; either payment may come first; a card paid twice is reported, never refunded automatically |
| Limits per client address | 10 wrong claim codes per 10 minutes; 20 claim / take-back / checkout attempts an hour |
| Euro price | two of four sources (Kraken, Coinbase, Bitstamp, mempool.space) must agree within 2 % — the Pi cannot reach mempool.space most of the time |

## What the tests do not cover

- No real payment has ever gone through any of this. Every payout and return was run
  against a fake phoenixd, a stubbed chain and a fake Stripe.
- In a real browser, against the demo: the shop with a live price, creating an order, the
  payment page, lock and unlock, the print page, the redeem page with a refused address,
  the operator's list and print view. **Not** clicked there: a successful claim, a
  take-back, the Stripe redirect.
- Stripe's real API has never been called: field names follow its documentation, and the
  statement-descriptor suffix `SATWIRE` may be refused by the account's settings. The
  rehearsal will show.

## How the operator likes to work

German, short answers, results first. He reviews what he can see himself. He rejected
elaborate versions of simple pages more than once: build the plain thing. Ask only what is
really his to decide, and keep working on the rest.
