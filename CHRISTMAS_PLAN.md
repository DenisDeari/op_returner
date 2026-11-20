# SatWire Christmas — build plan

Written 2026-11-20 from a long design session with the operator. **Phase 1 (Hold) is built**
— see *Where the build stands* at the end, and `CLAUDE.md`, "SatWire Christmas", for how it
works. Phases 2–5 are not. Read `CLAUDE.md` first; this file only adds what is specific to
the gift product. Everything under **Decided** is the operator's decision — do not reopen it.

## What it is

A painted A5 card that carries a personal message and a scratch-off QR code. The giver pays
with their own bitcoin; SatWire holds it; the recipient scans the code, picks Lightning or
on-chain, and receives it. At that moment the giver's message is published in an OP_RETURN.

The operator sells **the card**, for euros or sats. He does not sell bitcoin: the gift always
comes from the giver's own bitcoin. Holding the gift until it is claimed is custody; that
risk was raised once and the operator accepted it. Do not raise it again.

Christmas is deliberately **detached from normal SatWire**: its own pages, its own table,
and a gift message never appears on the public wall.

## Decided

| Topic | Decision |
|---|---|
| Model | Claim code: money is held, recipient redeems by scanning one QR code. No seed phrase on paper |
| Options | **A** — SatWire prints and posts the card. **B** — the giver prints it at home |
| Prices | A: 15 EUR + 2.50 EUR flat postage (Europe, provisional). B: 5 EUR |
| Paying | Either everything in bitcoin (one payment: gift + card price converted at the live rate), or the card by credit card (Stripe, EUR) and the gift in bitcoin. The order is complete when both parts are paid |
| Gift size | Maximum 1,000,000 sats. The draft uses a 25,000-sat minimum; not explicitly confirmed |
| Fee reserve | The giver chooses it at purchase — this is the existing `feeRate` chosen at intake, nothing new. Fees never come out of the gift |
| Redeemable from | The giver may pick a date; before it the code shows only "opens on …" |
| Expiry | The giver picks 1, 3, 6 or 12 months (maximum one year). After it the code stops working |
| Pull-back | Until the gift is claimed, the giver can lock it and take it back at any time from their order page. Expiry uses the same path. No message is published on a pull-back |
| Wall | Never. `isPublic` is always 0 for a gift |
| QR code | One code, under a scratch-off sticker. It is a personal link; the page recognises the gift, nothing is typed |
| Languages | German and English |
| Stripe | The Bubby account. Live key is in `.env` as `STRIPE_SECRET_KEY` (copied 2026-11-20, backup `.env.bak-20261120-stripe`). No test key exists: the rehearsal is a real 5 EUR payment, refunded afterwards |
| Treasury | The operator says float is not a constraint |

## The card

- A5 portrait (148 x 210 mm), flat, about 300 g, uncoated.
- **Side 1:** the artwork (120 x 170 mm inside a paper border) with the giver's message
  printed on it. The painter leaves a calm area of about 100 x 60 mm, wherever she likes.
  Theme: how a message is kept forever in the Bitcoin blockchain. Small "title · painted by"
  line in the bottom border.
- **Side 2:** a small ₿ ornament, three redeem steps, the scratch-off QR code, satwire.io.
- Dark green C5 envelope with a red ₿ seal.
- Because the message position is the painter's choice, each motif needs its own stored
  message box (x, y, width, height, text colour).

Production for option A is **not settled**. The message differs per card and sits on the
artwork, so cards cannot be fully pre-made. The operator's printer is a Brother MFC-J4340DW
inkjet (rear single-sheet slot, reportedly up to about 300 g — untested). Two candidates,
to be decided by a paper test:

1. Print shop pre-prints the artwork with the calm area almost unprinted; the operator
   overprints the message (side 1) and the QR code (side 2) per order.
2. The operator prints both sides per order at home.

Either way the server needs an **operator print page** (A5, both sides) per order, and
option B needs the same page for the giver. Use the browser's print function; this machine
has no rasteriser, so there is no server-side PDF.

## How it fits the existing code

A gift is an ordinary `requests` row with one new status, **`gift_held`**, between "paid"
and "publish". Every publishing and refund pass in `reconcile.js` selects rows by an
explicit list of statuses (`payment_confirmed`, `op_return_failed`, `processing_op_return`,
`refund_processing`, `refund_failed`), so a new status is on none of them.

On claim the row gets the recipient's destination and moves to `payment_confirmed`; the
existing, tested machinery does the rest. **No new transaction builder.**

| Paid | Claimed | What happens |
|---|---|---|
| on-chain | on-chain | `op_return_creator.js` spends the payment UTXO: OP_RETURN + recipient output (`targetAddress`, `amountToSend`), change to the operator |
| on-chain | Lightning | phoenixd pays the recipient; the payment UTXO publishes the message with `amountToSend = 0`, the rest becomes operator change |
| Lightning | on-chain | `fulfilLightning`: the treasury pays OP_RETURN + recipient output |
| Lightning | Lightning | phoenixd pays the recipient; the treasury publishes the message |

Facts checked in the code on 2026-11-20:

- Payment is recorded in `routes/webhook.js` (on-chain, sets `payment_confirmed` at one
  confirmation, then `fulfillRequest`) and `lightning.js` `recordPayment` (Lightning). Both
  need a branch: a gift row goes to `gift_held` and is **not** fulfilled.
- `reconcile.js` `reportStrandedFunds` and `alerts.js` select
  `paymentTxId IS NOT NULL AND opReturnTxId IS NULL AND refundTxId IS NULL`. A held gift
  matches. Both need a guard, or every held gift is reported as stranded money.
- Check `cleanup.js` (archive, webhook retirement at 62 h, redaction at 180 days — a gift can
  be held for a year and its message must survive until it is claimed or pulled back) and
  the admin views for the same assumption.
- `feeRate` is stored per row at intake, so the giver's reserve needs no new logic. The
  recipient's address type is unknown at purchase: price the recipient output at the largest
  size (43 vB, P2TR/P2WSH) and its dust limit (573).
- `lightning.js` already has `payLightningAddress`, `sendToAddress`, `createInvoice`,
  `getBalance`. Paying a recipient is the same shape as `attemptLightningRefund`: at most
  once, and an unknown outcome goes to a human. Decide whether the recipient gives a
  Lightning address only or may also paste an invoice (that would need a new phoenixd call).
- `TREASURY_MAX_SPEND_SATS` defaults to 250,000. A Lightning-paid gift claimed on-chain is a
  treasury spend, so it must be raised above 1,000,000 plus fees.
- `express.json` in `server.js` already keeps `req.rawBody`; a Stripe webhook can verify its
  signature without new middleware. Node in the container is v18.
- The EUR price needs a rate. The draft reads `https://mempool.space/api/v1/prices` in the
  browser; the server must fetch its own and fix the rate when it quotes.

## Phases

Everything sits behind `CHRISTMAS_ENABLED` (default off), so each phase can go live unseen.

1. **Hold.** `gifts` table (order token, code hash, motif, option, shipping address,
   redeemable-from, expiry, amounts, Stripe session, state) linked to a `requests` row;
   status `gift_held`; intake endpoint that validates and quotes before any address or
   invoice is shown; the payment branches; the guards listed above. Shipping addresses are
   personal data — redact them after the card is posted.
2. **Claim and pull-back.** Code generation, claim page, the four payout paths, the giver's
   lock-and-take-back (payout to the giver, no OP_RETURN; the card price is not returned),
   attempt limiting.
3. **Stripe.** One-time Checkout session for the card price (statement descriptor suffix
   SATWIRE), `POST /api/webhook/stripe` with signature check and an idempotency table, no
   SDK. Pass the key through `docker-compose.yml` (needs `docker compose up -d webapp`).
   SatWire needs its **own** webhook endpoint and signing secret in the Stripe dashboard;
   Bubby's secret belongs to Bubby's endpoint.
4. **Pages.** The real `/christmas` page from the draft, the giver's order page (bearer
   link, no e-mail system), the print pages, a Telegram message per paid option-A order,
   and "posted" marking for the operator.
5. **Rehearsal.** All four payout paths on mainnet with a 25,000-sat gift, the Stripe
   payment and refund, and a scratch-then-scan test on the printed card. Then switch on.

New test suite in `~/op_returner_tests/` for phases 1 and 2; the existing suites stay green.

## Invariants to add to CLAUDE.md as they are built

- Automation never publishes or refunds a held gift.
- A gift is claimed at most once — a conditional `UPDATE` is the lock, as in `refund.js`.
- The code is never stored in plaintext; only its hash. It must still be printable later, so
  derive it (HMAC of the gift id under a secret in `.env`) rather than storing it.
- Guessing is limited per client address (`http_hygiene.js` `clientIp`), never globally.
- A Lightning payout is paid at most once; an unknown outcome goes to a human.
- Fees never reduce the gift.
- Nothing is quoted before every economic parameter is validated.
- A Stripe webhook body is a doorbell: verified, then only triggers a lookup.
- A gift row is never on the wall.

## Deliberately left out

E-mail, server-side PDF, user accounts, automatic return at expiry (the giver pulls it back).

## Open

- Paper test: does the Brother take 300 g, and does a scratched QR code still scan?
- Which production route for option A (see *The card*).
- Final postage and countries; Impressum, privacy notice and withdrawal terms on the page.
- Which wallet app to recommend to recipients (test on the operator's phone).
- Lightning destination format at claim (address only, or invoice too).
- Message length: the draft allows 280 characters; the OP_RETURN size is part of the reserve.
- The artwork itself: the painter works from `/christmas/formats`.

## Where the build stands

| Phase | State |
|---|---|
| 1. Hold | **Built and deployed 2026-11-20** (commit `0530afe`), switched off. Order, price, payment, hold, every guard |
| 2. Claim and pull-back | **Built and deployed 2026-11-20**, switched off. Claim on-chain and over Lightning, lock, unlock, take back on both rails, the operator's three resolutions |
| 3. Stripe | **Built and deployed 2026-11-20**, and not offered: it needs this service's own webhook secret (see *What the operator has to do*). Checkout for the card, the webhook as a doorbell, the page's own check when a webhook is lost |
| 4. Pages | **Built and deployed 2026-11-20**, switched off. The shop (from the approved draft, with a live price), the order page, the print-at-home card, the redeem page `/g`, the operator's gift list with print and "posted". `christmas.js`: 465 assertions, 190 reintroduced bugs all caught. Run once in a real browser. **Not done:** the real paintings, the legal pages, Kommando |
| 5. Rehearsal | not started |

Roughly 85 % of the whole build is done: everything is built and tested except what needs
the operator — the paintings, the legal texts, the Stripe webhook secret — and the
rehearsal with real money.
Further phases are built on branch `christmas` in the worktree `~/sw_christmas_wt` on the
Pi, never in the live checkout.

### Phase 2: what was built

Read `backend/src/gift_claims.js` first — its header is the design — and `CLAUDE.md`,
"Claiming and taking back", for how to operate it.

| | |
|---|---|
| `gift_claims.js` | new. Claim on-chain, claim over Lightning, lock, unlock, take back (an on-chain builder of its own, and Lightning), the reconcile hook, the operator's three resolutions, the recipient's view |
| statuses | `gift_paying`, `gift_payout_unknown`, `gift_returning`, `gift_return_unknown` (constants in `gifts.js`). A finished return is `refunded` with `refundTxId` |
| `schema.js` | `GIFT_COLUMN_MIGRATIONS`: lockedAt, claimedAt, claimMethod, claimDestination, payoutRef, payoutFeeSats, payoutAt, payoutFailure, returnedAt, returnDestination. Rehearsed on a copy of the production database before the deploy: ten columns added, every request row unchanged |
| `lightning.js` | `decodeInvoice`, `payInvoice`; the treasury ceiling raised by exactly the gift's own payout for that one transaction; `refundState` is null for a gift that has been held |
| `refund.js`, `request_service.js`, `reconcile.js` | a gift is never refunded to its payer once it has been held — refused in all three |
| `routes/christmas.js` | `POST /order/:token/lock`, `/unlock`, `/take-back`; `GET` and `POST /claim/:code`; limiters |
| `routes/admin.js` | `POST /api/admin/gifts/:requestId/resolve-payout`, `/resolve-return`, `/release`; fulfil and refund refuse every `gift_*` status |
| `alerts.js` | the two unknown states are critical; a claimed gift's alert says whether the gift itself is already paid |

**How it works, in four lines.** An on-chain claim gives the row its `targetAddress` and
moves it to `payment_confirmed`; the ordinary publisher does the rest. A Lightning claim
goes `gift_paying` → phoenixd pays → `amountToSend = 0` → `payment_confirmed`, so the message
is published with no recipient output. A pull-back goes `gift_returning` → `refunded`.
Every one of them starts with one conditional `UPDATE` that only a `gift_held` row whose
`gifts.payoutRef IS NULL` can pass.

**The rule that shaped it:** an outcome that is not known — a Lightning payment phoenixd
could not report, an on-chain return whose broadcast may have landed, a lock whose worker
died — is **never reverted to `gift_held`**. A held gift can be claimed over Lightning, so
reverting is how a gift gets paid twice. It goes to a human, who settles it with the admin
endpoints.

**How it was checked.** Four new sections in `christmas.js` (G claim on-chain, H claim over
Lightning, I lock and take back, J never twice), against the real routers, a fake phoenixd
that can drop the connection mid-payment and a chain stub that can time out, refuse, or
report its inputs spent. Among them: five simultaneous attempts on one gift, six times
over, with exactly one winner each time; every state a gift can be in thrown at all twelve
things that could move it; and a ledger at the end — every gift that left, left exactly one
way. Then `tools/christmas_mutations.py`: 117 bugs put back one at a time, each caught.
The first full run of the new sections found no fault in the phase 2 code. The mutation
run then missed three bugs, and one of them was a real gap, since closed: the operator's
"paid" and "not paid" arriving at the same moment could leave a gift on hold *and* marked
paid — claimable by nobody, though never paid twice.

**Chosen without asking, cheap to change:** a recipient gets ten wrong codes per ten
minutes per address before a 429, and claim or take-back attempts are limited to twenty an
hour per address.

### Phase 3: what was built

`backend/src/stripe_card.js`; `CLAUDE.md`, "The card by credit card", says how it works and
what it must never do. In short: an order with the card by credit card is two payments in
either order — bitcoin for gift + reserve, a Stripe Checkout for the card — and the gift
can be claimed once both are in. The webhook is a doorbell: its signature is checked, and
then Stripe itself is asked whether exactly this card's price was paid. If the webhook is
lost, the giver's page and the recipient's page ask Stripe themselves.

**Decided while building, without asking — each cheap to change:**

- **Card only** at Checkout (no SEPA, no wallets that settle later), so "paid" is known at once.
- **A Checkout page is payable for two hours**; after that the order page makes a new one.
- **Either order of payment is allowed.** A giver can pay the card and never send the
  bitcoin; the order is then archived unpaid after a week like any other, and the card
  payment stays in Stripe until refunded by hand. If that should not be possible, phase 4
  can make the order page ask for the bitcoin first.
- **A card paid twice is reported, not refunded.** The code has no refund call at all.
- **The operator is told after one day** about a held gift whose card is still unpaid.

**Sharing the Stripe account with Bubby** was checked against Bubby's webhook handler: it
acts only on sessions carrying `user_id` or `strategy_id`, and ours carry neither, so a
gift-card payment does nothing there; and ours ignores every event that is not marked
`satwire_gift_card`. What cannot be checked from here: the Checkout page and the card
statement show the *account's* name (with SATWIRE appended). Look at it in the rehearsal.

### Phase 4: what was built

`CLAUDE.md`, "The card and the pages", describes it. To see it while the product is off:
`tools/christmas_demo.sh start` on the Pi, then `ssh -N -L 3999:localhost:3999 raspidenis-ts`
and open `http://localhost:3999/christmas`.

**Decided while building, without asking — each can still be changed, the first only
until a card has been printed:**

- **The link on a card is `https://satwire.io/g#<code>`.** Short, so the QR code stays
  coarse and scannable through scratch-off residue; the code in the fragment, so it reaches
  no access log. Once cards exist this cannot change.
- **The giver of a posted card (A) is never shown its code.** Only we print it. The giver
  of a print-at-home card (B) gets it on the print page, and only while the gift can be
  redeemed.
- **Seven steps in the shop**, two of them new next to the draft: validity (1/3/6/12
  months) and the fee reserve as three choices — Economy (2 sat/vB), Normal (10), Fast (30).
- **A posted card's address is deleted 60 days after it was posted.**
- **The operator is reminded after two days** of a paid card that is not marked posted.
- **No e-mails**, as planned: the order link is shown, kept in the browser, and the page
  says to keep it.

**Found by running it for real:** the Pi cannot reach mempool.space most of the time, and
that was the only source of the euro price — every order paid in bitcoin would have been
refused. The price now needs two of four sources (Kraken, Coinbase, Bitstamp,
mempool.space) to agree within 2 %.

### What the operator has to do before the card can be paid by credit card

1. In the Stripe dashboard, Developers → Webhooks, add an endpoint
   `https://satwire.io/api/webhook/stripe` for the event `checkout.session.completed`.
2. Put that endpoint's signing secret (`whsec_…`) into `.env` on the Pi as
   `STRIPE_WEBHOOK_SECRET`.
3. `docker compose up -d webapp` (when switching the product on; a restart is not enough).

Until then `/api/christmas/config` lists only `bitcoin`, and everything else works.

### Open before the product is switched on

**Only the operator can supply these:**

1. **The paintings.** The three motifs are placeholders drawn in SVG. Each real painting
   needs its image and its own message box (position, size, text colour) in
   `frontend/christmas/card.js`, and the shop's previews.
2. **Impressum, privacy notice, withdrawal terms** on the shop page, and a read of every
   German and English sentence on the four pages.
3. **The Stripe webhook secret** (see above), and a look at what the Checkout page and the
   card statement call the seller: the account is Bubby's.
4. **Which wallet to recommend** on the redeem page. It says "a Bitcoin wallet app" today.
5. **The paper test**: print the operator's card page (`/admin/gifts.html` → Print) on the
   Brother at A5, both sides, and scan the QR code through a scratched sticker.
6. **Final postage and countries**, and whether 25,000 sats stays the smallest gift.
7. `GIFT_CODE_SECRET` is not in `.env` yet. Create it when switching on, back it up like
   the mnemonic, never change it.

**To watch in the rehearsal (phase 5):**

8. **The redeem page must not promise minutes.** The giver's fee rate was chosen up to a
   year earlier; at the 2 sat/vB floor a claim transaction can sit unconfirmed when the
   mempool is full. The page says "shortly"; check that this reads honestly.
9. **phoenixd buys inbound liquidity when it needs it** — about 1 % plus a mining fee on
   2,000,000 sats at a time. A large Lightning-paid gift can cost the service that; it is
   not in the giver's price.
10. **Lightning at a claim depends on the node's own float** for a gift that was paid
    on-chain. With the node as it stands, large gifts will usually be offered on-chain
    only. Decide whether that is acceptable or the node needs funding.

**Left for later, and safe as it is:**

11. **Kommando does not know the five gift statuses.** It labels them by fallback and
    offers a Refund button for any row holding money; the server refuses it (409).
    `/admin/gifts.html` in the old admin panel does everything a gift needs. If gifts
    should be run from Kommando: repo `NetWorthTracker`, `frontend/src/lib/satwire.ts`.
12. **The shop shows the server's validation messages in English**, also on the German
    page (the order and redeem pages translate theirs).

### Decided for phase 2 (operator, 2026-11-20)

| Topic | Decision |
|---|---|
| What a pull-back returns | **Exactly the gift.** The reserve pays for sending it back; the card price stays |
| Which way a pull-back goes | **The way it was paid.** Paid on-chain: to a bitcoin address the giver names. Paid over Lightning: over Lightning. No cross-rail return |
| Lightning destination at a claim | **A Lightning address or a pasted invoice** for the gift amount |

### What phase 1 settled that this plan had left open

- **The reserve covers the Lightning payout fee too**, not only a transaction. phoenixd
  charges 0.4 % + 4 sat to pay a gift out, which is 4,004 sats on a million-sat gift — more
  than the on-chain claim at a low fee rate. The reserve is the larger of the two paths.
- **No service fee on a gift.** The card is the price. The bitcoin payment is gift + reserve
  (+ the card, if paid in bitcoin).
- **The gift amount lives on the request row** (`amountToSend`, no `targetAddress`), so a
  held row describes itself and the treasury's reservation needs no join.
- **The treasury ceiling was not raised.** A gift gets its own, `GIFT_TREASURY_MAX_SPEND_SATS`,
  passed to `canFund` for a gift only.
- **The expiry counts from the day the code becomes redeemable**, and start + validity must
  end within a year of purchase. A code that starts in two months cannot also run twelve.
- **Message: 280 characters**, priced by its on-chain bytes, held to the live text limit.
- **Postage countries are provisional:** the EU, plus CH, GB, IS, LI and NO
  (`config.js` `GIFT_SHIP_COUNTRIES`).

## Where things are

| | |
|---|---|
| `frontend/christmas/entwurf.html` | The approved draft of the sales page (static, no backend). The operator said it looks great |
| `frontend/christmas/formats.html` | The painter's brief. Deliberately bare — the operator cut three richer versions |
| `tools/christmas_formats/` | Generator for the brief (`gen3.py`, `art.py`); writes `formats.html` into the current directory |
| `backend/src/gifts.js`, `gift_pricing.js`, `eur_rate.js`, `routes/christmas.js` | Phase 1 |
| `backend/src/gift_claims.js` | Phase 2 |
| `backend/src/stripe_card.js` | Phase 3 |
| `~/op_returner_tests/christmas.js` | The suite for phases 1 to 3 (412 assertions). Outside the repo, like every other one |
| `~/sw_christmas_wt` (branch `christmas`) | The worktree later phases are built in. `~/sw_christmas_run_suites.sh` runs every suite against it |
| `tools/christmas_mutations.py` | Reintroduces 158 bugs into a copy of `backend/src`, one at a time, and checks the suite catches each. About forty minutes on the Pi |
| Bubby's Stripe code | `~/code/snp/routers/subscriptions.py` on the operator's Mac — subscription mode, a pattern to follow, not code to reuse |
