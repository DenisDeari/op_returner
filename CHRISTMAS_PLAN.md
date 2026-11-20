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
| 1. Hold | **Built and deployed 2026-11-20** (commit `0530afe`), switched off. Order, price, payment, hold, every guard. `christmas.js`, 163 assertions. Further phases are built on branch `christmas` in the worktree `~/sw_christmas_wt` on the Pi, never in the live checkout |
| 2. Claim and pull-back | **Code written 2026-11-20, NOT tested, NOT deployed.** On branch `christmas` only — see *Phase 2: where it stopped* |
| 3. Stripe | not started. `cardPayment: 'stripe'` is refused at intake until it is |
| 4. Pages | not started. `entwurf.html` is still a static draft that calls no API |
| 5. Rehearsal | not started |

Roughly 40 % of the whole build is done (the operator asked, 2026-11-20): phase 1 complete,
phase 2 about two thirds, phases 3 to 5 not begun.

### Phase 2: where it stopped

Stopped on the operator's word on 2026-11-20, at a clean point: the phase 2 code is
committed on branch `christmas` in the worktree `~/sw_christmas_wt`, and all seventeen
suites pass against it — but **those suites test phase 1 only. Not one assertion covers a
claim, a lock or a pull-back yet.** The live tree does not contain any of it.

**What is written** (read `backend/src/gift_claims.js` first; its header is the design):

| | |
|---|---|
| `gift_claims.js` | new. Claim on-chain, claim over Lightning, lock, unlock, take back (on-chain builder and Lightning), the reconcile hook, the operator's three resolutions, the recipient's view |
| statuses | `gift_paying`, `gift_payout_unknown`, `gift_returning`, `gift_return_unknown` (constants in `gifts.js`). A finished return is `refunded` with `refundTxId` |
| `schema.js` | `GIFT_COLUMN_MIGRATIONS`: lockedAt, claimedAt, claimMethod, claimDestination, payoutRef, payoutFeeSats, payoutAt, payoutFailure, returnedAt, returnDestination. Applied in `database.js` |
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

**What is left to do for phase 2, in order:**

1. **Write the tests.** The suite with its fakes already extended (invoice decoding and
   paying on the fake phoenixd, broadcast modes, spent outputs) is parked at
   `~/op_returner_tests/pending/christmas_phase2.js`; it still contains only the 163
   phase 1 assertions. Run it with
   `SATWIRE_ROOT=~/sw_christmas_wt SATWIRE_SRC=~/sw_christmas_wt/backend/src`. Do **not**
   copy it over `~/op_returner_tests/christmas.js` before phase 2 is merged: it requires
   `gift_claims.js`, which the live tree does not have. Sections to add:
   - **G. Claim on-chain** — the view (`ready`, no giver data); unpaid, unknown, malformed
     and order-link-as-claim-code all the same 404; the miss limiter; not-yet, expired and
     locked refused with the row untouched; a future-witness-version address refused;
     paid on-chain → the transaction pays the whole gift plus the message; paid over
     Lightning → the treasury does, for a gift above the ordinary ceiling; two claims at
     once, one wins; a publish that fails for good is **not refunded**, is alerted, and can
     be released and claimed again.
   - **H. Claim over Lightning** — every bad destination (wrong amount, no amount, expired,
     wrong chain, private host); balance too low is 503 and the gift stays held; address
     and invoice both paid once for exactly the gift; then a message-only transaction;
     `failed` puts it back on hold; `unknown`, `already paid` and a dropped connection go
     to `gift_payout_unknown` and block everything; a stuck `gift_paying` is moved by
     reconcile; both resolutions.
   - **I. Lock and take back** — a lock stops both claim methods; take-back on-chain pays
     exactly the gift to the giver, change to `/1/<index>`, no `OP_RETURN`, at the giver's
     fee rate on the real size; works when expired, locked or not yet redeemable; the
     wrong kind of destination for the rail is refused; a timed-out broadcast is
     `gift_return_unknown`, a unanimous rejection is held again; a claim racing a
     take-back, one wins; both resolutions, including the forced one.
   - **J. Never twice** — after a Lightning payout nothing can pay or refund the gift again:
     claim, take-back, `refund.js`, the admin's refund and release, the reconcile refund
     pass, the Lightning refund form.
2. **Mutation run.** Add phase 2 entries to `tools/christmas_mutations.py` (each lock's
   `payoutRef IS NULL`, the unknown-outcome branches reverting to held, the missing
   auto-refund guards, the standard-address check, the invoice amount check, the ceiling).
3. Rehearse the `gifts` column migrations against a copy of the production database.
4. Then `CLAUDE.md` (the section says phase 2 is not built — rewrite it), merge, deploy
   like phase 1: suites against the live tree, one restart.

**Open inside phase 2:** nothing of the operator's. Two things were chosen without asking
and can be changed cheaply: a recipient gets ten wrong codes per ten minutes per address
before a 429, and a claim or take-back is limited to twenty an hour per address.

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

### What phase 2 must not forget

Found while building phase 1; none of it is done.

1. **A claimed gift must never be auto-refunded to its payer.** On a claim the row goes to
   `payment_confirmed` and the ordinary machinery takes over — including
   `fulfillRequest`'s auto-refund and `reconcile.js` `refundStrandedRequests`, which send a
   terminally failed order's money to `refundAddress`, the address the payment *came from*.
   For a gift that is often an exchange's hot wallet. A gift whose claim fails for good has
   to go back to `gift_held` (or to a human), not to that address.
2. **Refuse a recipient address whose output is larger than 43 vBytes.** The price covers
   the five standard types; bitcoinjs also accepts future witness versions.
3. **`treasury.js` still enforces the ordinary 250,000-sat ceiling when it spends.** A
   Lightning-paid gift claimed on-chain needs the gift ceiling passed in for that request —
   not the global raised.
4. **A Lightning claim needs phoenixd to hold the gift.** For a gift that was paid on-chain,
   the money is in the payment UTXO, not in phoenixd. Check the balance before offering
   Lightning at the claim, and treat "cannot pay right now" as "try on-chain, or later" —
   never as a failed claim.
5. **Once a Lightning-paid gift has been paid out over Lightning**, the treasury owes it
   only the message transaction. `rowTreasuryCost` counts the whole gift until the row is
   published; decide whether that brief over-reservation matters.
6. **The giver's fee rate was chosen up to a year earlier.** At the 2 sat/vB floor a claim
   transaction can sit unconfirmed when the mempool is full. The claim page should say so
   rather than promise minutes.
7. **phoenixd buys inbound liquidity when it needs it** — about 1 % plus a mining fee on
   2,000,000 sats at a time. A large Lightning-paid gift can cost the service that; it is
   not in the giver's price.
8. **Kommando and the old admin panel do not know `gift_held`.** Kommando labels it
   "gift held" by fallback and offers a Refund button for any row holding money; the server
   refuses it (409), which is safe but not helpful. Give the status a label, drop the
   buttons for it, and keep held gifts out of its "needs attention" list (repo
   `NetWorthTracker`, `frontend/src/lib/satwire.ts`).
9. `gifts` has no column migrations yet. Phase 2 will need some (claimed-at, payout
   reference, lock); add a `GIFT_COLUMN_MIGRATIONS` list to `schema.js` the way
   `REQUEST_COLUMN_MIGRATIONS` works, and run it in `database.js`.

## Where things are

| | |
|---|---|
| `frontend/christmas/entwurf.html` | The approved draft of the sales page (static, no backend). The operator said it looks great |
| `frontend/christmas/formats.html` | The painter's brief. Deliberately bare — the operator cut three richer versions |
| `tools/christmas_formats/` | Generator for the brief (`gen3.py`, `art.py`); writes `formats.html` into the current directory |
| `backend/src/gifts.js`, `gift_pricing.js`, `eur_rate.js`, `routes/christmas.js` | Phase 1 |
| `~/op_returner_tests/christmas.js` | Its suite (phase 1, 163 assertions). Outside the repo, like every other one |
| `~/op_returner_tests/pending/christmas_phase2.js` | The same suite with the fakes phase 2 needs; the phase 2 assertions are still to be written |
| `~/sw_christmas_wt` (branch `christmas`) | The worktree later phases are built in. `~/sw_christmas_run_suites.sh` runs every suite against it |
| `tools/christmas_mutations.py` | Reintroduces 52 bugs into a copy of `backend/src`, one at a time, and checks the suite catches each |
| Bubby's Stripe code | `~/code/snp/routers/subscriptions.py` on the operator's Mac — subscription mode, a pattern to follow, not code to reuse |
