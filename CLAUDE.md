# op_returner / SatWire — notes for future agents

Live Bitcoin service at <https://satwire.io>. A customer pays to an address we derive,
and we publish their message on-chain in an `OP_RETURN` output. **This code moves real
customer money.** Read this before changing anything under `backend/src/`.

## How to talk to the operator

Plain language. Short sentences. Say the essential thing first, then the detail.

The operator runs this service and makes the decisions; they do not need to be walked
through your reasoning to approve something. Lead with what is true and what it means for
them — "the limit is 20,000 bytes, that is about 43,000 sats for the biggest picture" —
not with the mechanism that produced it.

Concretely:

- **Answer first, evidence second.** If asked why something happened, say why in one
  sentence, then show the numbers.
- **Numbers over adjectives.** "1,500 bytes, 5,250 sats, 160×120" beats "quite small".
- **Name the cost in sats**, not in vBytes, whenever a person has to decide something.
- **Tables for anything with more than three values.** They get read; paragraphs do not.
- **Say what still needs doing, and what it would cost if skipped.** Ranked, not listed.
- **Flag the risk once, clearly, then do the work.** Do not re-raise a concern the
  operator has already decided on.
- **Never bury a problem in the middle.** If something broke, or you broke it, that goes
  at the top, in one sentence, without softening.

Jargon is fine when it is the actual name of a thing (`OP_RETURN`, dust limit, P2WSH).
It is not fine as a substitute for explaining what happened.

The operator may switch languages. Follow them, and keep the same plainness — a
translated wall of jargon is no better than the original.

## The rule everything else follows from

**Never take money for a transaction we cannot broadcast.**

Every economic parameter is validated in `routes/api.js` (`validateRequestParams`)
*before* a payment address is quoted. If you add a new parameter that affects the
transaction, validate it there too — not in the builder, which runs after the customer
has already paid.

This is not theoretical. It has now cost customers money twice:

- **2026-05-26** — a customer paid 2311 sats with `amountToSend: 100`, below the 546-sat
  dust limit. The signed transaction was non-standard and the network rejected it, after
  the money was taken. Nothing retried it, nothing refunded it, and nobody noticed for
  66 days. Delivered eventually on 2026-08-01 in tx `900e71e3…`.
- **2026-08-06** — four orders in ninety minutes, one customer, all paying a **P2WSH**
  recipient. Every fee estimate in the codebase added a flat 31 vBytes for the recipient
  output, the size of a *P2WPKH* output; a P2WSH output is 43. Two orders were priced
  below the minimum relay fee and caught before broadcast; two cleared that and were
  rejected by BlockCypher as dust, because 548 sats clears our flat 546 limit but not the
  573 BlockCypher wants for that output type. All four were auto-refunded, correctly and
  within a second — but the customer paid 1526 sats in refund fees for our arithmetic and
  got nothing published. See **Sizing and dust** below.

The pattern in both: an economic assumption that was true for the *common* case, applied
to a case that did not match. Size and price everything from the actual scriptPubKey.

**2026-08-07 — a latent one, found by audit and fixed before it fired.** Archiving does not
overwrite `status`, and `reconcile.js` was the only read path in the service with no
`archivedAt` guard anywhere in it. A request the customer *cancelled* that was later paid
and force-fulfilled once would land at `op_return_failed` with a payment recorded — an
ordinary retry candidate. From there the scheduled pass owned it: it would republish a
message somebody had explicitly withdrawn, up to `MAX_FULFILL_ATTEMPTS`, with no human in
the loop, and `runReconciliation` runs on startup so the next deploy would have triggered
it. No customer hit this. The guard now sits on both publishing passes and deliberately
*not* on the refund pass — refusing to publish must not turn into keeping the money.

## Invariants — do not break these

| Invariant | Enforced in |
|---|---|
| A recipient output is 0 or ≥ the dust limit **for its own script type** | `routes/api.js`, clamped again in `op_return_creator.js` and `treasury.js` |
| Output sizes come from the real scriptPubKey, never from an assumed address type | `tx_sizing.js`, used by `queue.js`, `op_return_creator.js`, `refund.js`, `treasury.js` |
| The OP_RETURN output size is computed, never hand-rolled from the payload length | `tx_sizing.js` `opReturnOutputVBytes`, used by `queue.js`, `op_return_creator.js`, `treasury.js` |
| Everything prices from the **on-chain** byte count, never the stored string | `payload.js` `byteLength`, called by `queue.js` and `routes/api.js` |
| A payload's bytes must match the media type it declares | `payload.js` `validate`, magic-byte sniff at intake |
| A payload is only ever rendered as an inert raster type from a closed allowlist | `frontend/js/app.js` `RENDERABLE_KINDS`, `frontend/admin/admin.js` |
| The effective fee rate is never below `MIN_EFFECTIVE_FEE_RATE` (2 sat/vB) | `config.js`, applied in `op_return_creator.js`, `refund.js` and `treasury.js` |
| The built transaction's fee clears the relay minimum for its *actual* signed size | `op_return_creator.js` and `treasury.js`, checked after `extractTransaction` |
| Outputs never exceed inputs — checked *before* signing | `op_return_creator.js`, `treasury.js` |
| Every input's signature is validated before the transaction is finalized | `op_return_creator.js`, `treasury.js` |
| Every broadcast asks the whole provider chain — no money path talks to one host | `op_return_creator.js`, `refund.js`, `treasury.js` |
| One treasury spend at a time, and the process remembers what it just spent | `treasury.js` spend lock and UTXO ledger |
| A retry re-sends the bytes it already signed; it never rebuilds | `treasury.js` `attemptedSpends` |
| No single treasury transaction may take more than `TREASURY_MAX_SPEND_SATS` | `config.js`, refused in `treasury.js` |
| Every builder embeds the payload's **decoded** bytes, and checks they match the declared type | `payload.js` `decode`/`validate`, called by `op_return_creator.js` and `treasury.js` |
| The internal API validates economics at intake, exactly as the public one does | `routes/internal.js` via `validateRequestParams` |
| A request that has any sign of payment is never deleted | `cleanup.js`, `routes/api.js` DELETE |
| Automation never publishes a message the customer withdrew | `reconcile.js`, `archivedAt IS NULL` on both publishing passes |
| An archived request is never on the public wall | `wall.js` `WALL_SELECT_SQL` |
| The wall listing never carries image bytes — they are fetched one at a time | `wall.js` `WALL_SELECT_SQL` CASE |
| The payload endpoint runs the listing's own predicate, from one shared string | `wall.js` `WALL_WHERE_SQL` |
| A payload URL is keyed on the txid, never on the request id (a bearer capability) | `wall.js` `WALL_PAYLOAD_SQL` |
| Every payload refusal is identical, so it cannot be used as a moderation oracle | `wall.js` `findPublicPayload` |
| A standardness rejection is one host's policy — ask them all; only `bad-txns-*` stops the chain | `chain_providers.js` `contested` |
| A public response is a whitelist, never a row spread | `wall.js`, `PUBLIC_REQUEST_FIELDS` in `routes/api.js` |
| A confirmation that could not be read is never recorded as "unconfirmed" | `confirm_watch.js` |
| `opReturnConfirmedAt` is a UI signal — no money path may read it | asserted in `confirmations.js` |
| A refund never runs twice — conditional `UPDATE` acts as the lock | `refund.js` |
| Never auto-refund when the payment UTXO is already spent | `NO_REFUND_FAILURES`, `reconcile.js` |
| The refund address comes from the chain, never from the webhook body | `routes/webhook.js` |
| The admin panel's image allowlist matches the wall's, and neither contains SVG | `IMAGE_KINDS` in `frontend/admin/admin.js`, asserted against `RENDERABLE_KINDS` |
| A block explorer being slow never hides the order behind it | `frontend/admin/admin.js` `showDetails` paints before it fetches |
| A notification carries the picture itself, in one Telegram call | `notifier.js` `sendPhoto` |
| A photo Telegram will not take falls back to text — silence is the worst outcome | `notifier.js` `fire` |
| A notification never throws into a money path, whatever the row holds | `notifier.js` `fire`, decode inside the promise |
| The fee surcharge shown to the customer equals the one the server charges | `frontend/js/app.js`, asserted against `queue.js` arithmetic |
| Nothing user-supplied reaches `innerHTML` unescaped | `frontend/admin/admin.js`, `frontend/js/app.js` |
| Wall text is rendered with `textContent`; a wall image is a DOM-built `<img>` — neither ever reaches the HTML parser | `frontend/js/app.js` `renderWall`, `payloadImage` |
| The wallet view never spends BlockCypher's quota | `chain_providers.js` `getAddressSummaries` |
| A balance that could not be read is never shown as 0 | `wallet_scan.js`, `incomplete` / `stale` flags |
| Nothing in a webhook body is acted on until the chain confirms it | `routes/webhook.js` `verifyPaymentOnChain` |
| A request row is archived, never deleted | `cleanup.js`, `request_service.js` |
| An archived row is never a payment target, never fulfilled, never auto-refunded | `archivedAt IS NULL` in `routes/webhook.js`, `routes/api.js`, `cleanup.js` |
| An address that holds money is never archived — it is reported to a human | `cleanup.js` `recordUnexpectedPayment` |
| Every DDL statement lives in one place, shared with the tests | `schema.js` |
| A row is redacted, never removed — index, address and path always survive | `cleanup.js` `redactOldArchivedRequests` |
| A webhook teardown that could not be confirmed is never recorded as done | `cleanup.js`, `webhook_manager.js` `deleteWebhookIds` |
| A hook is judged by address as well as id, so a registration in flight is never pruned | `webhook_reconcile.js` `judgeHook` |
| An archived row holding money is never hidden from the operator | `routes/admin.js` |
| Plaintext HTTP is redirected, but **never** for a request with a body | `http_hygiene.js` `forceHttps` |
| A redirect only fires on an explicit `x-forwarded-proto: http` — never on a guess | `http_hygiene.js` `forceHttps` |
| A long `max-age` is only ever sent for a URL that changes when its bytes change | `http_hygiene.js` `staticCacheHeaders` |
| The admin panel is `noindex`, by header so it also covers `admin.js` | `http_hygiene.js` `noIndexAdmin` |
| A wall image reserves its height before the bytes arrive | `styles.css` `.payload-img` |
| The admin bearer token is `sessionStorage` only — never `localStorage` | `frontend/admin/admin.js` |
| A rejected admin token is thrown away centrally, not at 14 call sites | `frontend/admin/admin.js`, shadowed `fetch` |
| `/admin` and `/api/admin` answer only from the home network — anything via Cloudflare, or from a public peer, gets a 404 | `http_hygiene.js` `adminFromHomeOnly`, mounted first, on every path, in `server.js` |
| The admin is recognised by the DECODED, normalised path — never by the raw prefix | `http_hygiene.js` `isAdminPath` |
| `X-Forwarded-For` is never a client address — Cloudflare's header, or else the socket | `http_hygiene.js` `clientIp` |
| Port 3000 is published on IPv4 only | `docker-compose.yml` |
| The admin password can be guessed 5 times per address per 15 minutes, then not at all | `routes/auth.js` |
| A lockout is per client address — never global, which would be a DoS handle | `routes/auth.js` |
| "Who is this" has one definition, shared by every limiter | `http_hygiene.js` `clientIp` |
| No Lightning invoice the treasury cannot pay for — this order plus every open one plus a margin | `lightning.js` `canFund`, at intake, under `acquireIntakeLock` |
| A Lightning payment is believed only from phoenixd, by OUR stored hash, carrying OUR request id | `lightning.js` `checkInvoice` |
| A webhook body is a doorbell: HMAC-checked, then only triggers a lookup | `routes/webhook.js` `POST /lightning` |
| A signed treasury transaction is on the row before it is broadcast, or it is not broadcast | `treasury.js` `onSigned`, `lightning.js` `fulfilLightning` |
| A Lightning refund is paid at most once; an unknown outcome goes to a human, never a retry | `lightning.js` `attemptLightningRefund`, `reconcile.js` `unstickAbandonedLocks` |
| `paymentTxId` is a txid only when `paymentMethod` is not `lightning` | every caller listed under *Lightning* |
| A Lightning order's derived address is never shown — nothing watches it | `routes/api.js` `publicRequestView` |
| A sweep goes to the treasury address and nowhere else; the destination is not a parameter | `routes/admin.js` `POST /lightning/sweep` |
| Whether signed bytes are on chain is `signedTxFate`: exists / dead (input spent by a CONFIRMED other tx) / unknown → wait. Never `/tx/:id/status`, never "the explorers lack it" | `chain_providers.js`, used by `treasury.js` and `lightning.js` |
| Bytes a silent host might have taken are kept as possibly-accepted and never rebuilt | `chain_providers.js` `mayHaveBeenAccepted`, `treasury.js` |
| One worker per Lightning order; a second one writes nothing | `lightning.js` `fulfilling`, `request_service.js` |
| One upvote per voter per message — the primary key, not application code | `schema.js` `CREATE_WALL_VOTES_SQL` |
| A voter is stored as a keyed hash, never as an address | `wall_votes.js` `voterId` (HMAC under `system_settings.wall_vote_key`) |
| Only a message on the wall can be voted on, and every refusal is the same 404 | `wall_votes.js` via `wall.WALL_EXISTS_SQL` (built from `WALL_WHERE_SQL`) |
| The wall emits a vote COUNT, never who voted | `wall.js` `WALL_SELECT_SQL` |
| Nothing anywhere branches on a vote count except the wall's sort | — keep it that way |
| The recipient address and amount open, close and clear together | `frontend/js/app.js` `setRecipOpen` |
| Automation never publishes or refunds a held gift | `reconcile.js` selects by explicit status; `gift_held` is on no list |
| Every statement that records a payment takes the status from the row | `gifts.js` `PAID_STATUS_SQL`, used by `routes/webhook.js`, `routes/api.js`, `lightning.js` |
| A gift row carries its `giftId` from the INSERT that creates it | `queue.js` |
| Nothing a giver can pay exists before every parameter of the gift is validated and priced | `routes/christmas.js`, `gifts.js` `validateOrder` |
| Fees never reduce the gift: the reserve covers the dearest way it can be claimed | `gift_pricing.js` `quote`, from each builder's own estimate |
| An operator cannot fulfil or refund a gift in any `gift_*` status by hand | `routes/admin.js`, `gifts.isGiftOnlyStatus` |
| A gift leaves hold through one conditional UPDATE that only a `gift_held` row with no payout on record can pass | `gift_claims.js` `HELD_ROW_SQL`, `CLAIMABLE_GIFT_SQL`, `RETURNABLE_GIFT_SQL` |
| A payout or a return whose outcome is unknown is never put back on hold automatically | `gift_claims.js` (`claimLightning`, `returnOnchain`, `takeBack`, `releaseAbandonedLocks`) |
| A gift that has been held is never refunded to its payer | `request_service.js`, `refund.js` `GIFT_REFUNDABLE_STATUSES`, `reconcile.js` `refundStrandedRequests`, `routes/admin.js` |
| A Lightning payout is written to the gift before its row moves on | `gift_claims.js` `claimLightning` |
| A pull-back returns exactly the gift, the way it was paid, and publishes nothing | `gift_claims.js` `takeBack` |
| A recipient address is one of the five standard types | `gift_claims.js` `standardRecipientScript` |
| The treasury ceiling is raised only by a claimed gift's own payout, for that one transaction | `lightning.js` `fulfilOnce` |
| A Stripe webhook body is a doorbell: verified, then only an event id and a session id are read; "paid" is asked of Stripe | `stripe_card.js` `handleWebhook`, `sessionPaysGift` |
| A card is marked paid by one conditional UPDATE, for exactly its price in EUR | `stripe_card.js` `recordCardPaid` |
| At most one payable Checkout page per gift; none is made when Stripe cannot be asked | `stripe_card.js` `startCheckout` |
| Nothing about the giver, and no order link, goes to Stripe; no metadata key the account's other product reads | `stripe_card.js` `createSession` |
| `stripe_card.js` requires no money module and none requires it | asserted in `christmas.js` |
| A claim code is handed out only by the two print views, and only while the gift can be redeemed | `gifts.js` `printView`, `isPrintable`; `routes/christmas.js`, `routes/admin.js` |
| A code travels in a URL fragment, never in a path; the card's link format is permanent | `gifts.js` `claimUrl`, the four pages |
| The Christmas page files are reachable only through their routes, and only while switched on | `christmas_pages.js` |
| A card's price in sats needs two price sources that agree | `eur_rate.js` `consensus` |
| A claim code and an order link are never stored — only their SHA-256 | `gifts.js`, `routes/christmas.js` |
| A gift row is never on the wall | `wall.js` `WALL_WHERE_SQL` |
| A held gift is excluded from the stranded reports only while it is a gift AND `gift_held` | `reconcile.js`, `alerts.js` |
| The EUR price never reaches a module that builds or broadcasts | `eur_rate.js`, asserted in `christmas.js` |

A fee at exactly 1 sat/vByte sits on the minimum relay fee and providers reject it as
`non standard: low fee rate`. That is why the floor is 2, not 1. The extra always comes
out of the service fee, never out of what the customer is charged.

## Layout

```
backend/src/
  routes/api.js         intake validation, status polling, feedback, the wall, payment QR
  payload.js            what goes in the OP_RETURN and how big it is — text or image
  routes/webhook.js     BlockCypher payment callbacks — UNAUTHENTICATED, every value re-read from the chain
  routes/admin.js       Bearer-token admin API (fulfil, refund, alerts)
  routes/internal.js    API-key-only, treasury-funded publishing
  schema.js             every CREATE TABLE and column migration, side-effect free
  queue.js              derives the address and computes the quote
  tx_sizing.js          output sizes and dust limits, derived from the scriptPubKey
  op_return_creator.js  builds, signs and broadcasts the OP_RETURN transaction
  refund.js             returns funds to the payer when a request terminally fails
  reconcile.js          periodic safety net: unstick, retry, refund, report
  chain_providers.js    BlockCypher → mempool.space → blockstream.info, with fallback
  alerts.js             current problems, computed from the DB (not from logs)
  notifier.js           Telegram messages on every order event
  cleanup.js            retires webhooks at 62h, archives unfunded requests at 7 days
  webhook_reconcile.js  what BlockCypher actually holds, vs what the database believes
  request_events.js     durable per-request history — append-only, fire-and-forget
  wallet_scan.js        read-only balance view over every branch of the seed
  wall.js               the public message wall query, its cache, and why each term exists
  confirm_watch.js      notices when a published OP_RETURN actually reaches a block
  qr.js                 BIP21 payment URIs rendered as SVG QR codes
  lightning.js          Lightning: phoenixd client, pricing, treasury capacity, payment, publishing, refunds
  failure_reasons.js    which failures are permanent, and which must never auto-refund
  routes/wallet.js      admin-only, strictly read-only wallet API
  gifts.js              Christmas gift cards: codes, order validation, the held state, the giver's view
  gift_claims.js        a held gift leaves: claimed (on-chain, Lightning), locked, taken back; the operator's resolutions
  stripe_card.js        the card by credit card: Stripe Checkout, its webhook, and asking Stripe whether it was paid
  christmas_pages.js    the four Christmas pages and when they exist; keeps their files from being served directly
  gift_pricing.js       what a gift costs — pure arithmetic, from each builder's own estimate
  eur_rate.js           the EUR price, for the card only, from four sources of which two must agree; never required by a money path
  routes/christmas.js   /api/christmas: config, quote, order intake, the giver's order view, lock, take-back, card checkout, claim
  routes/auth.js        the admin bearer check, shared by admin.js and wallet.js
                        (behind http_hygiene.js adminFromHomeOnly, which keeps the internet out)
```

`reconcile.js` runs on startup and every 30 minutes. It is the reason a dropped request
can no longer go unnoticed — but it also means **a deploy can move real money**, because
it will finish any order left stranded.

## Sizing and dust

`tx_sizing.js` is the single source of truth. Nothing else may hardcode an output size or
a dust threshold.

An output is `8 + 1 + script.length` vBytes. The sizes that matter:

| Type | Output | Dust limit we use |
|---|---|---|
| P2PKH (`1…`) | 34 | 546 |
| P2SH (`3…`) | 32 | 546 |
| P2WPKH (`bc1q…`, 42 chars) | 31 | 546 |
| P2WSH (`bc1q…`, 62 chars) | 43 | **573** |
| P2TR (`bc1p…`) | 43 | **573** |

The dust limit is Bitcoin Core's `GetDustThreshold`: 3 sat/vB against the cost of making
the output plus the cost of spending it. **Core discounts the witness part of that spend;
BlockCypher does not.** Core would take a 330-sat P2WSH output; BlockCypher wants 573 and
is first in the broadcast order. We quote against the stricter, undiscounted rule — a
threshold that clears every provider is the only one that keeps the promise above.

The result is floored at `DUST_LIMIT_SATS` (546), so this is only ever a tightening: the
undiscounted formula puts P2WPKH at 537 and P2SH at 540, and relaxing a limit that is not
causing trouble buys nothing.

The change output is always P2WPKH, so the flat 546 is the right limit for it. The
*recipient* output is whatever the customer gave us.

**Taproot works, and it only works because `config.js` registers an ECC backend.**
bitcoinjs routes a bech32m v1 address through `payments.p2tr()`, which refuses to decode
one until `initEccLib` has been called. `wallet_scan.js` had the only call, lazy and
scoped to its own derivation, so until 2026-08-07 the payment path had none:
`toOutputScript` threw and intake reported a valid `bc1p…` address as *not a valid Bitcoin
address for this network*. It failed closed, so no money was ever at risk, but a Taproot
customer was turned away and a Taproot payer could not be auto-refunded.

The registration lives in `config.js` because every module on a money path requires
config, so there is no import order in which a Taproot address reaches `toOutputScript`
first. **Do not move it into a module that only some paths import.**

`frontend/js/app.js` mirrors this arithmetic to preview the cost, to name the minimum next
to the amount field, and to run the image budget search. It recognises types by address prefix rather than decoding —
it only drives a preview, and the server remains the authority — but if you change
`tx_sizing.js`, change it there too or the quote will not match what was displayed.

Three details in that mirror are load-bearing. `opReturnOutputVBytes` must match
`tx_sizing.js` exactly — `image_payloads.js` asserts it across 0..12000 bytes, because the
budget search picks a payload size from a price and a disagreement means the browser targets
a size the server charges differently. The other two survived the 2026-08-08 rebuild verbatim:
the `bc1p` test must come **before** the `bc1q` one (a P2TR address is also 62 characters,
so a single "bc1" branch under-quotes both P2WSH and P2TR by 12 vBytes), and the amount
hint must keep naming the real minimum out loud. Parity was checked against
`tx_sizing.js` across all six address types after the rebuild; re-run that check if you
touch either side.

## Image payloads

A customer can publish a picture instead of text. The browser resizes and re-encodes it to
WebP (JPEG where WebP encoding is unavailable), the row stores **base64**, and the chain
gets the **decoded bytes**. `payload.js` is the single source of truth for both.

**The stored length is not the on-chain length.** That is new — before images, `message`
was the payload, and `Buffer.byteLength(message)` answered both questions. For an image row
it answers neither: base64 is 33% larger. Anything that quotes, validates or builds must go
through `payload.byteLength()`. Pricing the stored string overcharges every image customer
by a third; the reverse under-quotes, which is the failure the top of this file is about.

**There is no envelope and no magic prefix of our own.** WebP and JPEG are self-identifying
(`RIFF….WEBP`, `FFD8FF`), so anyone can pull the OP_RETURN data out of the transaction and
get a complete, valid image file — verified by a byte-identical round trip through nothing
but a hex decode. A prefix would cost the customer real sats to encode a convention only we
understand. `payloadKind` on the row is for our own rendering, not for the chain.

`payloadKind` is NULL on every row written before this existed, and NULL means text. That is
deliberate and must not be backfilled: NULL already carries the right meaning.

### Sizing, corrected

`tx_sizing.js` `opReturnOutputVBytes()` is now the only place the OP_RETURN output is
measured. Three modules used to hand-roll it and **all three were wrong past 75 bytes**:

| Where | Old form | Under-counted by |
|---|---|---|
| `queue.js` | `11 + messageBytes` | up to 4 vBytes, no safety margin |
| `op_return_creator.js` | `script.length + 9` | 2 vBytes, absorbed by `FEE_SAFETY_VBYTES` |
| `treasury.js` | `script.length + 9` | 2 vBytes, **and it has no safety margin at all** |

Both assume a one-byte push prefix and a one-byte script varint. Neither holds once a
payload passes 75 bytes (the push widens) or a script passes 252 (the varint widens). At the
64-byte messages this service had actually published, every one of them was exactly right —
the same shape as the 2026-08-06 bug: an assumption true for the common case, silently false
for a new one. The treasury one was live and reachable at `max_payload_size` 1000.

### The wall never carries image bytes

`GET /api/wall` returns **no payload for an image row** — the `CASE` in `WALL_SELECT_SQL`
keeps it out of the result set entirely. The card gets an `opReturnTxId` and the browser
fetches the picture from `GET /api/wall/payload/:opReturnTxId`.

It used to inline the base64. At the 20,000-byte limit that is ~27 kB of JSON per image and
over a megabyte for a full page of 50 — unauthenticated, uncompressed, and deliberately
un-rate-limited, on every single homepage visit.

Three things make the split safe, and all three must stay:

- **`WALL_WHERE_SQL` is one string, used by both queries.** There are now two places that
  decide whether a customer's picture is public, and the listing is the one a human looks
  at. A payload endpoint with a weaker predicate would serve the bytes of a message the
  operator had hidden or the customer had withdrawn while the listing correctly refused to
  mention it — a silent leak behind a visible guard. `wall_image_render.js` reintroduces
  exactly that bug and checks it fails.
- **Keyed on `opReturnTxId`, never the request id.** A request id is a bearer capability
  (`GET /api/request-status/:id` is public), so putting one in a URL the homepage emits
  would hand every visitor read access to that order. A txid is already public.
- **Every refusal is an identical 404.** Distinguishing "no such transaction" from "hidden
  by the operator" turns the endpoint into an oracle for moderation decisions.

The endpoint serves **decoded bytes with a `Content-Type` from our own enum**, plus
`nosniff`. That is both smaller than base64 and safer than the `data:` URL it replaced —
the frontend no longer builds a URL out of customer content at all.

`cachedAt` moved from the JSON body to the `X-Wall-Cached-At` header. In the body it changed
every 10 seconds even when nothing was published, so the ETag differed on every request and
every open tab re-downloaded the whole listing once a minute.

### Rendering somebody else's picture

The rule that kept the text wall safe — `textContent`, never `innerHTML` — does not extend
to an image. What replaces it, on both the public wall and the admin panel:

- **A closed allowlist of media types.** The `data:` URL's type comes from that constant,
  never from the row. Interpolating a server-supplied type is how `data:text/html` ends up
  rendering on the origin that also serves `/admin`.
- **Base64 is re-validated client-side** before the string is concatenated into a URL.
- **The element is built with DOM calls and appended**, never interpolated into an
  `innerHTML` template, so the payload never reaches the HTML parser.
- **Anything unexpected renders nothing** and falls back to a text description.

**Never add `image/svg+xml`.** It is tempting — SVG is already text, so it costs no base64
overhead, and a minified logo is ~300 bytes. It is also markup carrying `<script>` and
`<foreignObject>`. The server refuses it at intake and the frontend refuses it at render;
both sides have to keep refusing it.

### The limits, and which one actually bites

Four ceilings sit on top of each other. The lowest wins.

| Ceiling | Value | Where |
|---|---|---|
| Text | **20,000 bytes** live (seeded 1,000) | `system_settings.max_payload_size` |
| Image | **20,000 bytes** live | `system_settings.max_image_payload_size` |
| Builder backstop | 20,000 bytes | `op_return_creator.js` `MAX_ON_CHAIN_PAYLOAD_BYTES` |
| Browser encoder | 1024 px longest edge | `frontend/js/app.js` `IMAGE_SIZES` |
| Bitcoin standardness | 100,000 bytes | Core v30 default, not our constraint |

**The composer trims typed text to the limit, and it must not trim against its own
fallback.** `frontend/js/app.js` starts at `MAX_BYTES = 1000` because `recalc()` runs once
before `/api/config/limits` resolves, and the trim happens as the customer types — so for
one fetch's width the page would cut a paste at 1,000 bytes against a live limit of 20,000,
silently, with no error and no way to tell what was lost. `LIMITS_LOADED` gates it: nothing
is cut until the server's figure is in, and an oversize payload in that window is refused at
intake with a message instead. Found 2026-10-26 while answering "why did that message look
cut off" — it was not the cause that time, and it would have been eventually.
`operator_view.js` section 8b holds it in place.

`POST /api/admin/config/limits` sets the first two and **clamps both against the builder
backstop**. That clamp is not optional: a settings value above it would be quoted to a
customer and then refused by the builder *after they had paid*.

**The live text limit is 20,000 bytes, not the 1,000 `database.js` seeds.** Read the
`system_settings` row before quoting either number. It was 10,000 and was raised to the
builder backstop on 2026-10-26, on the operator's decision and on the evidence below that a
19,820-byte payload has been published and mined. A full 20,000 bytes of text costs the
customer about 43,000 sats at the 2 sat/vB floor, so the ceiling is now priced, not
configured: text and image share the same number and neither can go higher without changing
`MAX_ON_CHAIN_PAYLOAD_BYTES`.

**`database.js` seeds `max_image_payload_size` at 2,000, not 20,000.** Production was raised
to 20,000 by hand and that is the live value; a *fresh* database gets 2,000, and the admin
panel has no control for this key — `frontend/admin/index.html` exposes only the text limit,
and `admin.js` POSTs only `maxPayloadSize`. So a rebuilt database silently caps images at a
tenth of what this document describes, and the only way to raise it is the API directly. Read
the row before trusting either number.

**In practice the picture usually runs out before the bytes do.** Most photos at 1024 px
land well under 20,000 bytes, so the encoder's ladder is the binding limit, not the setting.
The budget slider stops at whichever bites first and says which one it was.

What a budget buys, at 2 sat/vB (WebP, measured on a detailed 4000×3000 photo):

| Image | Bytes | Total |
|---|---|---|
| 96×72 | ~850 | ~3,950 sats |
| 160×120 | ~1,500 | ~5,250 sats |
| 256×192 | ~2,840 | ~7,930 sats |
| 512×384 | ~7,880 | ~18,000 sats |
| 1024×768 | ~20,000 | ~42,250 sats |

### Resolution first, quality second

`encodeWithin` walks the size ladder largest-first and takes **the first size that fits at
all**. The binary search inside a rung already finds the best quality that size can afford,
so the result is the biggest picture the budget buys and then the sharpest version of it.

There used to be a quality gate — a size was only accepted at quality >= 0.4, on the
reasoning that a smeared big picture reads worse than a clean small one. **That gate cost a
customer 41,890 sats on 2026-08-09.** A high-resolution iPhone photo with a ~19,900-byte
budget could have been 800x600 at quality 0.22; the gate rejected it, rejected 640x480 at
0.30 and 512x384 at 0.38, and returned 400x300 at 0.92 — spending the whole budget on
quality nobody asked for, at a quarter of the picture. The customer had asked for the
smallest format at the highest resolution and got exactly the opposite trade.

Do not reintroduce it. Whether a softer 800x600 beats a crisp 400x300 is a judgement about
someone else's picture and someone else's money; the composer shows the result and says when
compression was heavy, and the customer decides by looking. A threshold in here cannot.

The ladder tops at 1024 px and never upscales, so a small source stays its own size — rungs
above it are skipped rather than re-encoded to the identical canvas.

**Every browser gets WebP, and that took two goes to get right.** JPEG is roughly twice the
size of WebP at these rungs — a fixed header cost that barely shrinks as the image does — so
a browser without native WebP encoding used to cost the customer DOUBLE for the same picture.
That happened for real on 2026-08-09: an 18,522-byte JPEG quoted at 39,292 sats, where WebP
would have been about half. The order was stopped before publication and refunded.

The mistake was not the fallback, it was the reasoning. Keeping image decoding off the server
is correct — a decoder exploit on the machine holding the wallet seed is the worst outcome
this service has. But "not on the server" was quietly implemented as "whatever
`canvas.toBlob` happens to support", and a browser limitation became a product limitation.

`frontend/vendor/webp/` now carries libwebp compiled to WebAssembly (@jsquash/webp 1.5.0,
Apache-2.0, Google's Squoosh build), so the encoder no longer depends on the browser having
one. The security property is unchanged: it runs in the customer's browser, in the WASM
sandbox, and touches nothing of ours. Preference order is native WebP → WASM WebP → JPEG,
and the last one should now be unreachable.

Three things about that directory:

- **The `.js` and its `.wasm` must stay side by side.** The emscripten module resolves its
  own wasm relative to its own URL. Separating them fails only in a real browser.
- **It is loaded lazily**, on the first image, not at page load — it is ~280 kB on a page
  whose job is to show a wall of messages.
- **The files are pinned by SHA-256** in `image_payloads.js` and in `SHA256SUMS`. It is
  third-party binary code in a repository that moves money; its identity is checked, not
  assumed. Only `encoder.js` is ours.

`canvas.toBlob` is also what the native-support probe uses. It used to probe with
`toDataURL` and encode with `toBlob` — two separate implementations in every engine, allowed
to disagree — so the answer could simply be wrong. The probe checks `blob.type`, because a
browser that cannot produce a format does not throw, it silently returns PNG.

### A multi-kilobyte OP_RETURN does work — corrected 2026-10-26

**The largest OP_RETURN this service has broadcast is 19,820 bytes**, and it confirmed.
This section used to say 64 bytes and call the whole thing unproven; that was written
before the first image went out and was never corrected. The actual record:

| | |
|---|---|
| Order | `76908443-1c8c-4cea-be8c-ac2b49f028b1`, 2026-08-09 14:08 |
| Payload | 19,820 bytes, `image/webp` |
| Customer paid | 41,890 sats at 2 sat/vB |
| Published | `4aea4a5cb0bf23fc674e6a9a0442ada793bb41309b5e4a17434eaaf1edec0bc8`, **first attempt**, 0.5 s after the payment confirmed |
| Mined | block **961,740**, 2026-08-09 14:42 — 20 minutes later |

So the 20,000-byte backstop is not a guess any more: a payload one hundred and eighty bytes
under it has been through the whole path, at the relay floor, and got into a block without a
retry. What is *still* unproven is anything **above** 20,000 — raising
`MAX_ON_CHAIN_PAYLOAD_BYTES` is the untested step, not using the room below it.

**Which host took it is not recorded.** `request_events` logs `published` with the txid, not
the provider, so whether BlockCypher relayed it or `tryProviders` fell through to Esplora
cannot be read back. Treat BlockCypher's appetite for a large OP_RETURN as unknown rather
than as proven, and keep the contested rule that makes the difference survivable.

Two things reduce the blast radius of the untested part:

- A `datacarrier` rejection is now **contested**, so all three hosts are asked before it
  counts (see *Error classification*). Before that fix, BlockCypher alone could veto a
  transaction the others would have taken, and it refunded.
- `confirm_watch.js` reports a transaction that broadcast but never got mined.

Knots nodes still reject payloads over 83 bytes, which costs propagation but not validity —
the 19,820-byte one was mined in 20 minutes regardless. A multi-kilobyte transaction at the
2 sat/vB default is still a much bigger bet on the mempool than a 250-byte one.

**The safe way to test is the treasury**, not a customer order: `POST /api/internal/embed`
is API-key-only and spends from `m/84'/0'/0'/2/0`, so no customer money is involved. As of
2026-08-14 it is also a real probe: it broadcasts through the provider chain, so a
`datacarrier` refusal from BlockCypher is contested against both Esplora hosts instead of
ending the attempt. Until then the one path nominated for testing this was the one path
that could not ask anybody else. It is
text-only and bound by `max_payload_size` today — and raising *that* to run a probe would
silently raise the **public text intake limit**, which is why the image limit is a separate
key. A probe path needs its own setting, not a borrowed one.

The frontend inverts this: the customer picks a sat budget and the encoder binary-searches
quality and dimensions to fit. That search calls the same `opReturnOutputVBytes` mirror the
cost preview uses, so **the parity requirement below is sharper than it was for addresses** —
the browser is choosing a payload size from a price, and a mismatch means the encoder targets
a size the server prices differently.

Encoding happens entirely in the browser, and that is a security decision, not a convenience
one: no upload endpoint, no temp files, and no image decoder parsing hostile input on the
machine holding the wallet seed. It also strips EXIF for free — phone photos carry GPS, and
this is a permanent public ledger.

## What the fee slider costs

**2026-08-11 — an order quoted at 124,970 sats, of which 97,576 was one slider.** A customer
attached a 12,038-byte picture, set a 1,000-sat payout to their own exchange deposit address,
and dragged the fee control to 10 sat/vB. They did not pay.

The arithmetic is not in dispute — `queue.js` priced it correctly:

| Term | vBytes | At 2 sat/vB | At 10 sat/vB |
|---|---|---|---|
| OP_RETURN output (12,038 bytes) | 12,053 | | |
| Recipient output (P2PKH) | 34 | | |
| Input, change, overhead | 109.5 | | |
| **Transaction** | **12,197** | 24,394 | 121,970 |
| Service fee | | 2,000 | 2,000 |
| To the recipient | | 1,000 | 1,000 |
| **Total** | | **27,394** | **124,970** |

The rate multiplies the *whole* transaction. On a 200-byte message a step is worth ~250 sats
and nobody notices; on a 12 kB picture it is ~12,000, and the slider is the most expensive
control on the page while looking like the most incidental. Both numbers were already on
screen — the total updated live, and the breakdown had the split. What was missing was the
link between the control and the number.

Three things now say it out loud, and none of them changes what is POSTed:

- **The chip carries the surcharge**, not just the drawer. The drawer is `grid-template-rows:
  0fr` until somebody clicks it, and a warning nobody opens is not a warning. It is hidden
  entirely at the minimum rate so it is never a permanent scold.
- **The surcharge is `quoteSats(bytes, MIN_FEE, …)` subtracted from the total**, never
  `totalN.textContent` — that element is written from inside a `requestAnimationFrame` and is
  mid-animation whenever `recalc` runs.
- **An entered payout amount is shown against what publishing costs**: "1,000 sats reach that
  address. 123,970 sats publish your message." The dust warning still wins when it applies —
  that is the one that would actually block a payment.

`MIN_FEE` comes from `/api/config/limits`, which has always sent `minFeeRate` and which the
page always threw away, keeping a hardcoded 2 in the markup instead. It now also drives
`feeIn.min`, so raising `MIN_FEE_RATE` server-side can no longer leave a slider offering a
rate that intake rejects.

**`Math.ceil(vb) * rate`, never `Math.ceil(vb * rate)`.** `queue.js` rounds the vBytes up
before multiplying. The two differ by a few sats, and `operator_view.js` asserts the frontend
surcharge equals the backend one across all six address types — reintroducing the wrong order
fails it.

The recipient field was relabelled in the same pass. "Also pay a Bitcoin address — optional"
read, to this customer, as a way to send bitcoin somewhere: they filled in an exchange deposit
address, screenshotted that same deposit page as their message, and set the fee high the way
you would to make a payment arrive quickly. The wording now leads with what the field is.

## What the operator can see

The operator moderates this service by reading Telegram and opening the admin panel. Until
2026-08-11 an image order reached both as `[WebP image, 12038 bytes]` — a string that says
nothing about whether the picture belongs on a permanent public ledger.

### Telegram gets the picture

`notifier.js` `sendPhoto` uploads the decoded bytes with the caption attached, for all four
lifecycle notifications that hold a payload (new order, payment received, delivered, failed).

- **One call, not two.** The caption *replaces* the text message rather than following it.
  `withinRateLimit()` is a global hourly cap shared by every notification type, so a photo
  sent as a second call would halve how many orders the operator hears about in a busy hour.
- **Everything that can fail is decided before a rate-limit slot is spent** — not an image,
  caption over Telegram's 1,024 characters, undecodable base64. A photo we then fail to send
  must not cost the operator the text message that replaces it.
- **An over-long caption falls back rather than truncating.** Cutting HTML mid-tag turns a
  length problem into a parse error, and Telegram rejects the whole message.
- **The decode happens inside `fire`'s promise.** `payload.decode()` throws on a row that does
  not decode, and `notifyDelivered` is called from inside `request_service.js`'s fulfil path,
  whose catch turns any throw into `{ success: false }` — *after* the OP_RETURN was broadcast.
  Evaluating it in the argument expression would make a corrupt row look like a failed order.
- **Anything at all going wrong sends the text instead.** A picture Telegram will not take is
  worse than plain text; silence is worse than both.

**Every lifecycle notification names the payment method** (2026-10-26) — `⚡ Lightning`
or `⛓ On-chain`, from `notifier.js` `methodLabel`. On-chain is said out loud rather than
left blank: before this, the label appeared only on a new Lightning order, so an absent one
meant both "on-chain" and "this message does not say". The method is what tells the operator
whether an order is waiting on a confirmation (~10 minutes) or should already be on chain
(seconds). `NULL` is on-chain — every row written before Lightning, and every on-chain order
since — so the label must not be built from a truthiness test, and `methodLabel` compares
against the literal `'lightning'` rather than `lightning.LIGHTNING` because `lightning.js`
requires `notifier.js` and the import back would be a cycle on a money path. Each call site
passes the row's own column; `operator_view.js` reads the source and fails if one stops.

**The multipart body is built by hand.** The container runs Node 18, where `File` is not a
global and `require('node:buffer').File` prints an ExperimentalWarning — and axios only emits
`filename="…"` when a part carries a `.name`, which Telegram needs or it reads the part as a
plain string field instead of an upload. That was a choice between an experimental API and
twenty legible lines; in a repository that moves money, the twenty lines win. Do not
`require('form-data')` either: it exists under `backend/node_modules` only because axios
depends on it, it is not in `package.json`, and one `npm install` reshuffle would break a
module the money paths import.

### The admin panel shows it in the row

A thumbnail is appended to the payload cell after the `innerHTML` assignment — never
interpolated into it. `renderRequests` is one big template string, and this is the one origin
in the service holding a bearer token; the payload must not pass through the HTML parser here.
It goes through the same `imageElement` the details modal uses, so a row claiming
`image/svg+xml` renders nothing on both surfaces.

`IMAGE_KINDS` in `frontend/admin/admin.js` is a **second copy** of the wall's
`RENDERABLE_KINDS`. `operator_view.js` asserts the two are identical and that neither contains
SVG — previously only the public one was tested, and the admin one is the more dangerous half.

**A slow block explorer no longer hides the order.** `showDetails` used to build the whole
modal inside the same `try` as an awaited BlockCypher lookup, whose catch replaced the body
with one red line: a provider timeout took the customer's picture, their payment figures and
their refund address with it. The modal is now painted first and the lookup fills its own slot,
guarded by `histSlot.isConnected` so a late answer cannot land under a different order.

### A customer message stops being a warning once it is answered — 2026-10-28

`alerts.js` raised a `customer_message` alert from `userFeedback IS NOT NULL` alone, so
every message a customer had ever left sat in the warnings panel forever. Four of them,
all from one person on 2026-08-06, were still there in late October — long after the
orders had been refunded and the customer had been emailed. A panel whose job is showing
money that needs attention cannot also be an inbox nobody can empty.

`userFeedbackAckAt` is the fix: the alert query is now
`userFeedback IS NOT NULL AND userFeedbackAckAt IS NULL`, and the panel has a **Mark as
answered** button on those alerts (`POST /api/admin/requests/:requestId/feedback/ack`).

What it does *not* do matters as much:

- **The message is never cleared.** `userFeedback` and `userFeedbackAt` stay on the row;
  only a timestamp is added. The text is still in the request's details and still goes
  through redaction at 180 days like any other customer content.
- **It records a human, not a dismissal.** The endpoint writes a `feedback_answered`
  event, so the durable history says the operator dealt with the customer rather than
  that a warning was switched off.
- **It touches nothing to do with money.** One `UPDATE` of one timestamp column.
  Conditional on `userFeedbackAckAt IS NULL`, so a double click keeps the first time, and
  acknowledging an already-acknowledged message is a 200, not an error.

This is the only alert kind that can be dismissed. Everything else in the panel is
computed from the state of the order — a stranded payment stops being a warning by being
refunded or published, never by being clicked.

## The treasury

`treasury.js` publishes an OP_RETURN paid for out of the operator's own wallet at
`m/84'/0'/0'/2/0`. It began as the free-proof path, where the only money at risk was the
operator's and a failure meant retrying by hand.

**2026-08-14 — it was hardened, because Lightning has no UTXO.** A customer paying over
Lightning hands the service no spendable output, so the message still has to be paid for
somehow and this wallet is the only candidate. That turns a convenience path into a money
path, and it was missing most of what `op_return_creator.js` had learned the expensive way.

What changed, and why each one matters:

| Was | Now |
|---|---|
| broadcast POSTed straight at BlockCypher | goes through `chainProviders.broadcastTransaction` |
| spent the single largest **confirmed** UTXO | selects multiple inputs, re-pricing the fee as each is added |
| nothing stopped two spends colliding | one spend at a time, behind an in-process lock |
| change unspendable until it confirmed | the change outpoint is remembered and chained |
| no signature validation | every input validated before `finalizeAllInputs` |
| threw opaque `Error`s | returns `{ok, reason, permanent}`, the shape `op_return_creator.js` returns |
| nothing bounded a single spend | `TREASURY_MAX_SPEND_SATS`, default 250,000 |
| embedded `message` as UTF-8 | goes through `payload.js`, like every other builder |

Four of those need the reasoning kept, because the obvious version of each is wrong.

**The broadcast could not use the contested rule.** BlockCypher alone was deciding whether
a transaction was valid — on the one path CLAUDE.md nominates as *the safe way to test
whether a multi-kilobyte OP_RETURN relays*, where `datacarrier` is exactly the rejection
the contested rule exists for. The probe could not ask the other two hosts.

**It embedded the stored string.** `Buffer.from(message, 'utf8')` is right for text and
wrong for an image, whose row holds base64 — the chain would have received base64 ASCII,
a third larger and not a valid image file. The same stored-length-versus-on-chain-length
inversion the top of this file is about. `payload.validate` is called and not just
`decode`, because nothing on this path enforced that a payload's bytes match the type it
declares, and both the wall and the admin panel build a `data:` URL from the declared kind.

**Two spends a few seconds apart used to collide.** A provider's idea of which outputs are
unspent lags ours by however long propagation and indexing take, so both spends pick the
same input and the second is a conflicting double-spend: only one message ever reaches the
chain. On-chain that race is rare; over Lightning, invoices settle in under a second and
two customers paying at once is an ordinary Tuesday. So the process keeps its own ledger —
`spentOutpoints` for what it has spent, `pendingChange` for change no provider has indexed
— and unions it with what the chain reports. Both are memory only and both may be lost: a
restart falls back to the providers' view, which is stale but only ever *under*-reports
what can be spent.

**Selection reaches past the input cap on a second pass, and that is not a refinement.**
The treasury address is the reused change address of every treasury spend, so it is on
chain and anyone can pay it. Ten 294-sat outputs cost an attacker about 3,000 sats; with
confirmed-first ordering and a hard ten-input cap they filled every slot, and the search
gave up while an unconfirmed change output holding the whole balance sat one place further
down the list. The refusal then told the operator to top up a wallet holding millions. When
the first pass exhausts the cap without covering the fee, a second pass runs ordered by
value alone.

### The retry rule, which is the subtle one

A failed broadcast leaves the ledger untouched — nothing is known to have been spent.

It is tempting to go further and say a lost response is harmless because selection is
deterministic, so the retry rebuilds the identical transaction and the provider answers
"already known". **That is false exactly when it matters.** If the broadcast actually
landed, the chain's view is precisely what changed: the retry reads its input as spent,
finds the change output instead, and builds a *different* transaction carrying the same
message. Both confirm. The message is published twice and the treasury pays two fees —
about 500 sats for text, about 40,000 for a 20,000-byte image at the floor.

So a retry re-sends the bytes it already signed, keyed on `request.id` in `attemptedSpends`.
A caller supplying no id gets no protection, which is why the Lightning work must pass one.
The same id carrying different content is refused rather than published.

`inputs_already_spent` means something different here than on the customer path. For a
customer's payment it means the money is gone and nothing can be refunded; for the treasury
it means a view of our own wallet was stale, so it is transient. Only the ledger's own
optimism is withdrawn — an earlier version marked *every* input of the attempt spent, which
quarantined good confirmed money for the full TTL because one unrelated output had moved.

### The four gaps Lightning needed closed — closed 2026-10-02

This section used to list what stood between the treasury and a paid order. All four are
now done; see **Lightning** below for how.

| Gap | Closed by |
|---|---|
| a treasury spend wrote no database row | the order's row is claimed first, and the signed transaction is written to it (`pendingTxId`/`pendingTxHex`) BEFORE the broadcast, through `treasury.js` `options.onSigned` |
| `paymentTxId IS NOT NULL` could not see a Lightning payment | a paid Lightning order gets `paymentTxId = 'ln:<paymentHash>'`, so every existing "is it paid?" check covers it unchanged |
| no notification from this path | publishing goes through `request_service.js` `fulfillRequest`, which notifies exactly as for on-chain |
| `queue.js` priced 4 vBytes below the builder | a Lightning order is priced from `treasury.estimateTreasuryVBytes` itself (`lightning.js` `quote`) |

### The API contract changed

`POST /api/internal/embed` and `GET /api/internal/treasury` no longer answer 500 for every
failure. A treasury that needs topping up is `503` with `reason` and `permanent: false`; a
transaction the network refuses is `422`. A balance that could not be read is `503` with
`balanceKnown: false` rather than a confident `0` — the same rule the wallet view follows.

`createSelfFundedOpReturn` now takes a request-shaped object, matching
`createOpReturnTransaction`, so a caller holding a row can drive either builder.

## Lightning

Added 2026-10-02. A customer can pay over Lightning instead of on-chain. The node is
**phoenixd** (ACINQ), in its own container on the compose network; `lightning.js` holds
everything specific to it.

A Lightning payment hands the service no UTXO, so the customer's own payment cannot pay
for the OP_RETURN transaction. **The treasury pays instead**, and the Lightning income
accumulates in phoenixd until the operator sweeps it back on-chain into the treasury
(admin panel, "Sweep"). The treasury therefore needs a float, and the Lightning income is
what refills it.

### One order, start to finish

| Step | Where | What protects it |
|---|---|---|
| quote | `lightning.js` `quote`, via `queue.js` | priced from the treasury builder's own estimate, safety margin included; `frontend/js/app.js` `quoteLightningSats` mirrors it and `tests/lightning.js` asserts parity across six address types |
| can we pay for it? | `lightning.js` `canFund`, at intake | treasury spendable ≥ this order + every open Lightning order + `LN_TREASURY_MARGIN_SATS`; an unreadable balance is a "no"; over `TREASURY_MAX_SPEND_SATS` is refused here, not after payment |
| one at a time | `lightning.js` `acquireIntakeLock` | held from the check until the invoice is written, so two orders cannot both claim the same room |
| invoice | `routes/api.js` intake | phoenixd `createinvoice` with `externalId` = request id, 30-minute expiry; no BlockCypher webhooks; the derived address is never shown |
| payment | `lightning.js` `checkInvoice` | believed only from phoenixd `GET /payments/incoming/<hash>` — the hash from OUR row, and phoenixd's record must name this row's id. Three callers (signed webhook, status poll, reconcile) race safely: `paymentTxId IS NULL` is the once-only guard |
| publish | `lightning.js` `fulfilLightning` | `fulfillRequest` routes here; the treasury signs, the row records the signed bytes, THEN it broadcasts |
| refund | `lightning.js` `attemptLightningRefund` | the customer types a Lightning address once the order has failed for good; paid at most once |

### Why `paymentTxId = 'ln:<hash>'`

Because `paymentTxId IS NOT NULL` is "paid" in a dozen queries, and the alternative — a
new column and editing every one of them — fails silently the day one is missed. The cost
is the opposite discipline: **anything that treats `paymentTxId` as a real transaction must
branch on `paymentMethod` first.** Those places today: `reconcile.js` `retryFailedRequests`
(no `isOutputSpent` for Lightning), `refund.js` (branches to `lightning.js` before touching
the chain), the status endpoint's self-heal (asks phoenixd, not BlockCypher), and the admin
details modal (no block-explorer lookup). Forgetting one fails closed: `ln:…` is not a txid
and every provider refuses it.

`paymentReceivedSatoshis` is what the customer paid (`requestedSat`), never what phoenixd
kept after liquidity fees (`receivedSat`) — the underpaid alert compares it to the price.

### A crash can never publish the same message twice

`treasury.js` keeps signed-but-unconfirmed bytes in memory (`attemptedSpends`) so a retry
re-sends them rather than building a second transaction. Memory dies with the process. So
`fulfilLightning` passes `onSigned`, which writes `pendingTxId`/`pendingTxHex` to the row
**before** the broadcast — only while the row is still `processing_op_return` — and if that
write fails, nothing is broadcast at all.

**Every retry of signed bytes re-sends the same bytes first, and only then asks what became
of them** (`chainProviders.signedTxFate`). This rule was arrived at the hard way — two review
rounds on 2026-10-02 each found a way the obvious version published a message twice or
recorded an unpublished one:

| `signedTxFate` says | Meaning | Action |
|---|---|---|
| `exists` | a host has it, or one of its inputs is spent BY it | published |
| `dead` | one of its inputs is spent by a DIFFERENT, CONFIRMED transaction | it can never confirm: rebuild |
| `unknown` | anything else | keep the bytes, re-send and ask again next pass (`treasury_tx_unresolved` / `broadcast_unavailable`) |

What is deliberately NOT evidence, each of which looked like it was:

- **`GET /tx/:id/status`** — Esplora answers `{"confirmed": false}` for a txid that does
  not exist. Believing it recorded a never-broadcast message as delivered, unrefundable.
- **"inputs missing or spent"** on a re-send — Bitcoin Core says "already known" only while
  one of a transaction's outputs is unspent. An OP_RETURN never is; once the change has been
  spent by the next order, a transaction that DID confirm gets exactly this answer.
- **A refusal after a silent host** — `tryProviders` stops at the first definite "no", so a
  host before it that timed out may have accepted. `chainProviders.mayHaveBeenAccepted`
  detects that; such bytes are kept as possibly-accepted, never rebuilt.
- **"The explorers do not have it"** — broadcasts go to BlockCypher first, and one host's
  mempool can lack what another holds. Only a CONFIRMED conflicting spend proves death.

`treasury_tx_unresolved` is therefore not permanent: retries keep re-sending the same bytes
and asking. It never auto-refunds (`failure_reasons.js`), and a refund is refused while
`pendingTxId` is set. When the attempts run out it is the operator's: the admin panel's
**Resolve tx** button (`POST /api/admin/requests/:id/resolve-pending`) records it as
`published` or `dropped`, and refuses either answer the chain contradicts unless forced.
Dropping also makes this process forget the bytes; with the same inputs unspent, the rebuild
signs the identical transaction, so a wrong "dropped" still cannot double-publish.

One worker per order: reconcile releases a `processing_op_return` lock after 30 minutes on
the assumption the worker died. One merely queued behind the treasury lock is alive, so
`fulfilLightning` keeps an in-process set and a second worker is answered
`fulfilment_in_progress`, which `request_service.js` treats like "Lock not acquired" —
nothing is written, no attempt is burned.

### Refunds

There is no payer address for a Lightning payment, so the customer's order page asks for
a Lightning address (`user@domain`, LUD-16) once `lightning.refundState` says
`needs_address`. phoenixd resolves it and pays (`/paylnaddress`). The address is validated
narrowly (`LN_ADDRESS_RE`): phoenixd fetches `https://<domain>/.well-known/lnurlp/<user>`
for us, so no IP literals, ports or single-label hosts like `webapp`.

Three outcomes, three owners:

| phoenixd says | Recorded as | Who acts |
|---|---|---|
| sent | `refunded`, `refundTxId = 'ln:<hash>'` | nobody |
| failed — address or route | `refund_failed`, `ln_refund_failed: …` | the customer, with another address |
| failed — our node cannot pay (no balance, channel opening/closing) | `ln_refund_node_not_ready: …` | the operator, from the admin panel once phoenixd can pay |
| timeout, dropped connection, "already paid", "in progress" | `ln_refund_outcome_unknown: …` | the operator, after checking phoenixd's outgoing payments |

**An unknown outcome is never retried automatically** — not by the form, not by reconcile.
For the same reason `reconcile.js` never releases a stuck Lightning refund lock back into a
refundable state (it releases on-chain ones, which re-read the chain before spending); it
marks it `ln_refund_outcome_unknown` instead. A refund is also refused while a signed
treasury transaction is unaccounted for (`publication_unresolved`): the message may already
be on chain.

### Liquidity, and the first payments

phoenixd buys inbound liquidity automatically (2,000,000 sats at a time, about 1% plus a
mining fee). On a node with no channel, a payment too small to cover that goes into **fee
credit**: the customer's payment succeeds and the order publishes normally, but the money is
not spendable — it pre-pays the channel. Until a channel exists, **Lightning refunds fail as
`ln_refund_node_not_ready`** and wait for the operator. One payment large enough to open the
channel ends that phase.

### Offering it at all

`/api/config/limits` sends `lightning: true` only when phoenixd answers AND the treasury has
room for a 200-byte text at the floor rate (`lightning.isOffered`, cached 30 s). The page
defaults to Lightning when offered; an order intake still refuses is answered with
`code: 'lightning_unavailable'` and the page switches the customer to on-chain. A refusal for
a low treasury sends the operator one Telegram message per six hours.

`LIGHTNING_ENABLED=false` in `.env` is the kill switch; it needs `docker compose up -d webapp`.
It stops NEW orders only. Everything that receives or returns money — the webhook, invoice
polling, refunds, the sweep — keys on `LIGHTNING_CONFIGURED` instead, because an invoice
issued before the switch stays payable for half an hour and that money must be seen.

The offer decision is cached and refreshed in the background; `/api/config/limits` never
waits on phoenixd or an explorer. Public status responses carry only the reason CODE for a
Lightning order (`insufficient_treasury_funds`, not the treasury's address and balance), and
a refund address whose domain resolves to a private network is refused before phoenixd is
asked to fetch from it.

## The public wall

`wall.js` serves the messages customers chose to show on satwire.io. It is the only place
in the service where one customer's words are handed to strangers, so read the comment
block at the top of that file before changing the query — every term in the `WHERE` clause
is load-bearing and one of them is not obvious.

The non-obvious one: **`archivedAt IS NULL`**. Archiving deliberately does not overwrite
`status`, so a request the customer *cancelled* still reads `op_return_broadcasted` if it
was later paid and force-fulfilled. Without that term, a message somebody explicitly
withdrew appears on the homepage.

**`isPublic` already existed in the production database** as `INTEGER DEFAULT 1`, left from
the pre-2.0 schema — the code went in `a116ced`, the column could not follow, because
`ADD COLUMN` cannot be undone. Our migration therefore no-ops there with "duplicate column
name" and **the live default is still 1**, while a fresh database gets 0. All 25 existing
rows read `isPublic = 1`. Deploying against that naively would have published nineteen
customers' messages that nobody ever asked. Two things stop it, and both must stay:

- `routes/api.js` writes `isPublic` explicitly on **every** intake, 0 or 1 — never relying
  on the column default, because `queue.js`'s INSERT does not name the column and a row is
  therefore born `1`.
- `wall.js` additionally requires **`publicAt IS NOT NULL`**. That column is genuinely new,
  so it cannot have inherited anything: consent is the stamp, not the flag.

The 25 legacy rows were normalised to `isPublic = 0` on deploy. Do not "fix" the default in
`schema.js` — SQLite cannot alter one without rebuilding the table, and that is not worth
doing to a money database.

Three columns carry it, all defaulting to 0 on a *fresh* database:

| Column | Who sets it |
|---|---|
| `isPublic` | the customer, once, at intake — never changed afterwards |
| `hiddenByAdmin` | the operator, via `POST /api/admin/requests/:requestId/visibility` |
| `publicAt` | stamped alongside the opt-in |

They are separate on purpose. Hiding must not overwrite what the customer asked for, so
un-hiding restores their actual intent instead of guessing at it. **Everything published
before the wall existed stays private** — those customers were never offered the choice.

`isPublic` is written by a post-insert `UPDATE` in `routes/api.js`, placed immediately
after `requestQueue.add` and **before** `registerWebhook`. That ordering matters:
`webhook_manager.js` sleeps a deliberate 5 seconds between its two registrations, and a
crash on the far side of that await would lose the customer's choice silently — the order
completes, the message publishes, and it simply never reaches the wall.

It is deliberately *not* validated in `validateRequestParams`. That function guards the
money; wall visibility cannot make a transaction unbroadcastable, and mixing it in blurs
what that guard is for. It is type-checked at intake instead, and **rejected rather than
coerced** — `"false"` is a thing a caller might send meaning no.

Treasury-funded and free messages published through `routes/internal.js` create no
`requests` row at all, so they can never appear on the wall whatever `isPublic` says.

**Hiding is done from Kommando** (SatWire → Bestellungen → order → "Von der Wand nehmen"),
which calls the visibility endpoint above. On 2026-11-11 two of three identical "Hey
hacker…" messages (2 Nov, `708f3b95…` and `41e23bb9…`) were hidden that way; the 3 Nov copy
stays up.

### Upvotes — added 2026-11-11

The operator asked for a voting system. What was built, and why each choice:

| Choice | Why |
|---|---|
| Free, anonymous, undoable | No accounts here, and a paid vote would be a new money path for a ranking feature |
| One per client address per message | Same "who is this" as every limiter (`http_hygiene.js` `clientIp`); IPv6 cut to its /64 because privacy addresses rotate inside it |
| Stored as HMAC-SHA256(key, address) cut to 128 bits | A plain hash of an IPv4 address is reversible by trying all of them; the key is 32 random bytes in `system_settings.wall_vote_key`, created on first vote |
| `wall_votes (opReturnTxId, voter, at)`, PK on the pair | The one-vote rule is the schema; a second vote is an `INSERT OR IGNORE` no-op |
| Keyed on the txid | The request id is a bearer capability — same rule as the payload URL |
| `POST`/`DELETE /api/wall/:txid/vote` with `X-SatWire-Vote: 1` | No CORS on this origin, so a cross-site `<form>` cannot send the header and cannot vote with a visitor's address |
| Own rate limit: 30 per 10 min, 100 per hour, per address, refusals counted | Each vote is an fsync on the money paths' handle; probing txids runs out like anything else |
| Existence check runs `WALL_WHERE_SQL` | Hidden, withdrawn, redacted or un-stamped messages cannot be voted on, and their 404 is identical to an unknown txid's — not a moderation oracle |
| The listing carries `votes` (a count) and stays newest-first | "Top" is a client-side re-sort of the same page: one query, one cache, one ETag. With more than `MAX_LIMIT` (100) messages, Top ranks only the newest 100 — revisit then |
| A vote that changed the count calls `wall.invalidate()` | The next visitor sees it immediately rather than up to 10 s later |

Votes on a message that is later hidden stay in the table and come back if it is un-hidden,
the same way un-hiding restores the customer's own choice. Which messages *this browser* voted
on is in `localStorage` (`satwire_votes`) only to draw the arrow filled; every click's answer
from the server overwrites it.

`wall_votes.js` (tests) holds it: 62 assertions, and two guards were checked by reintroducing
the bug — dropping `WALL_WHERE_SQL` from `WALL_EXISTS_SQL` fails 6, dropping the header check
fails 4.

### The phone layout — 2026-11-11

On a 390 px screen the Broadcast button was below the first screen and the page was ~8,000 px
tall. What changed: the byte counter and the image button moved into a row under the message
(the counter now says `n / limit bytes`); the recipient fields went behind **+ Send sats too**
(see the invariant above — closing clears both); the header API link was dropped (it is in the
footer and the fold-out); on phones the hero subtitle is hidden and cards are compact; the wall
folds to 5 cards (8 at tablet width, 9 on desktop) with a **Show N more** button — the
server-rendered HTML still carries every card for crawlers; and a **dock** with the total and
a Broadcast button appears on phones once there is a message and the real button has scrolled
away. The dock clicks `#go`; it never places an order itself. The fee chip deliberately stayed
in the strip rather than moving into the total's fold-out: its surcharge is the warning
*What the fee slider costs* is about, and a warning nobody opens is not a warning.

### The preview dialog

The thumbnail opens a larger preview with the budget slider under it, so the customer judges
the actual picture before paying rather than a 96-pixel square.

**The slider is MOVED into the dialog, not copied.** `#img-budget-row` is appended to
`#imgview-slot` on open and back to `#img-budget-home` on close, carrying its listeners with
it. Two synced inputs would be two sources of truth for one number, and the one being
dragged could drift from the one actually driving the encode. `closeImageView` must run
before the dialog is hidden, or the only control ends up inside a hidden element.

The dialog computes nothing: `syncImageView` copies the composer's own strings across, so
the two can never describe different images.

`GET /api/payment-qr.svg?requestId=…` is the one public use of `qr.js`. It takes **only**
a request id and reads the address, amount and label from the row. Do not add an
`?address=` parameter the way the admin route has one — public, that is an open QR
generator and an address oracle against the seed. It refuses once `archivedAt` **or**
`webhooksRetiredAt` is set: hooks retire at 62h and archiving is at 7 days, and in the
4.4 days between, nothing is watching that address except the customer's own open tab.

## Confirmation, and the failure nobody could see

Every reconcile pass filters `opReturnTxId IS NULL`, so until 2026-08-08 nothing in the
service ever looked at a transaction again once it was broadcast. `DEFAULT_FEE_RATE` is
2 sat/vB — the relay floor, and exactly the tier a full mempool evicts. So "we took the
money, broadcast, and it vanished" was an outcome the operator could not have detected.

`confirm_watch.js` runs every 5 minutes, asks Esplora whether published transactions have
been mined, and records `opReturnConfirmedAt` / `opReturnBlockHeight`. `alerts.js` turns
a prolonged absence into a warning.

Three rules hold it in place:

- **Esplora only, structurally.** There is deliberately no BlockCypher implementation of
  `getTxStatus`, so `tryProviders` filters BlockCypher out on method presence alone. A
  view path cannot spend the webhooks' allowance even by accident.
- **An unreadable answer is not a negative.** On any provider failure the row is left
  exactly as it was. Recording "not mined" because a host timed out is the same mistake as
  showing an unreadable balance as zero.
- **It is a UI signal and never a money decision.** A one-block reorg un-mines a
  transaction; if `refund.js` or `reconcile.js` ever branched on this column, a reorg would
  become a refund. `confirmations.js` asserts that no money path reads it.

The alert is bounded at **both** ends — older than the watcher's give-up window and it is
not "unconfirmed", it is unchecked, and a warning nothing can ever clear teaches the
operator to skip the panel.

It is deliberately **not** a new status value: `wall.js` filters on
`status = 'op_return_broadcasted'`, so an `op_return_confirmed` status would silently empty
the public wall of every message the moment it got mined.

## Error classification

`chain_providers.js` sorts broadcast errors into buckets. Getting this wrong is
expensive, so check it when touching provider code:

- **already broadcast** (`txn-already-known`, and Core 28+'s "Transaction outputs already
  in utxo set" for a confirmed one) → this is *success*, not failure
- **fee too low** → retryable, and worth trying the other providers
- **inputs already spent** → an earlier attempt probably confirmed; never auto-refund
- **dust** → permanent, but only after every provider has been asked (see below)
- **permanent** (malformed, bad-txns-*) → stop at the first host, refund

**Consensus vs policy is the line that decides whether the fallback runs.** A `bad-txns-*`
rejection breaks a consensus rule: every node agrees, so the first host to say so has told
the whole truth and we stop. Everything else in `PERMANENT_ERROR_PATTERNS` is *standardness*
— dust, `datacarrier`, `scriptpubkey` — which each node operator **configures**. One host's
refusal there is an opinion, not a verdict, so all of them get asked and only unanimous
refusal is final. `classifyError` returns `contested` for that case.

`datacarrier` is the one that matters now. Core v30 raised the default OP_RETURN limit from
83 bytes to 100,000 and kept it configurable; Knots keeps the old limit. So the same
transaction is standard to one host and non-standard to the next, right now, by deliberate
choice. Without the contested rule, a BlockCypher `datacarrier` rejection would stop the
chain dead and auto-refund an order both Esplora hosts would have taken — 2026-08-06 exactly,
with a different reason string. `datacarrier` and `multi-op-return` are also in the permanent
list at all now: a bare `datacarrier` reply previously matched nothing and read as
*transient*, so the request retried to `MAX_FULFILL_ATTEMPTS` against a limit that cannot
change between attempts.

`tryProviders` stops at the first *permanent* rejection and never consults the remaining
hosts, so whichever host answers first gets to declare a transaction invalid — and a
permanent rejection is what triggers an automatic refund.

**Dust is the one exception, because providers genuinely disagree about it.** On
2026-08-06 BlockCypher called two transactions dust and the fallback stopped dead;
neither Esplora host was ever asked, and both would almost certainly have accepted them.
A dust rejection now falls through to the remaining providers and is only reported as
permanent once none of them has contradicted it. It stays *permanent* rather than
retryable, because no amount of retrying changes an output value — the request should
refund, not spin.

Do not extend that exception to anything else without the same evidence of disagreement.

## Retention: archive, never delete

A request row is the only record of what a customer asked for and which address they were
quoted. Deleting it makes a late payment unattributable — the wallet view sees money at a
derived address with nothing to explain it. Nothing is ever hard-deleted.

`archivedAt` marks a row dead. **`status` is deliberately left alone**, so it still says
how the order died; that is the part worth studying later. `archivedReason` is either
`cancelled_by_customer` or `abandoned_unpaid`.

Two deadlines, on purpose:

| At | What happens |
|---|---|
| 62h (`WEBHOOK_RETIRE_AFTER_MS`) | webhooks retired — two open hooks per abandoned order spend a quota the money paths need |
| 7 days (`REQUEST_ARCHIVE_AFTER_MS`) | one final chain check, then archive |
| 180 days (`REDACT_ARCHIVED_AFTER_MS`) | another chain check, then the content is dropped |

### Hooks you cannot see

`deleteWebhook` returns `undefined` on every path, so the database's idea of which hooks
are gone is a hope, not a fact. `listWebhooks` reads what BlockCypher actually holds.

`webhook_reconcile.js` holds the judgement, shared by the admin endpoints and the
scheduled sweep so the manual and automatic views can never disagree. A hook is
**orphaned** when nothing still needs it: no row claims it, or the row that does is
retired, archived or settled.

**A hook is matched by address as well as by id, and that is load-bearing.** `routes/api.js`
inserts the row, *then* calls `registerWebhook`, which sleeps five seconds between its two
registrations before either id is written back. For that window a live hook is claimed by
no row's id column. An id-only rule calls it orphaned and deletes the webhook watching a
customer who is about to pay. Addresses are `UNIQUE` per row and never reused, so matching
on them closes the window for nothing. Do not "simplify" this back to an id lookup.

Three layers, because none of them can see everything:

| Layer | Catches |
|---|---|
| retirement pass (62h, and settled at any age) | hooks whose row says they are finished with |
| `sweepOrphanedWebhooks`, same 6-hourly job | hooks BlockCypher still holds that no row needs — the only layer that can see a delete which silently failed |
| `GET`/`POST /api/admin/webhooks[/prune]` | the same thing, on demand, when a human wants to look |

**A teardown that could not be confirmed is never recorded as done.** The retirement pass
claims the row first (so a payment landing mid-pass stops it), then tears the hooks down
with `deleteWebhookIds` — awaited, and able to answer. If any delete fails, `webhooksRetiredAt`
is rolled back and the next pass retries. Leaving the stamp in place is precisely how a
hook goes live forever: the row says retired, so nothing ever looks at it again. The archive
pass stamps only on success for the same reason; the row is archived either way, and its
hooks fall to the sweep.

BlockCypher refuses deletes after roughly twenty in a burst — `"Limits reached."` — which
is exactly when a batch is being cleaned up. The scheduled sweep caps itself at 15 and
reports `remaining`; the manual prune is uncapped but stops the moment it sees a rate
limit rather than burning the quota it exists to protect.

The first real comparison, on 2026-08-07, found **24 hooks registered, 2 in use, 22
orphaned** — all belonging to rows hard-deleted before archiving existed. Hard deletion is
gone, so that source is closed; the sweep exists because the mechanism that *hid* it is
not. `WEBHOOK_SWEEP_ENABLED=false` turns it off.

**An address that turns out to hold money is not archived.** The amount, the txid and a
resolved refund address are written and a Telegram alert fires once; nothing automatic
touches it after that. Those writes are not cosmetic: the admin panel only renders its
Refund button for a row carrying a payment, and `refund.js` refuses outright when
`refundAddress` is null — without them the manual escape hatch would not exist.

Every write claims the row first and acts second, and carries all four money guards
(`paymentTxId`, `paymentReceivedSatoshis`, `opReturnTxId`, `refundTxId` all NULL). The old
code tore webhooks down *before* the guarded write, so a payment landing mid-pass left a
funded row whose hooks were already gone.

`webhooksRetiredAt` is a separate column rather than nulling `blockcypherHookId`:
`deleteWebhook` returns `undefined` on every path — missing token, 204, 404, network
error — so a deletion can never be confirmed, and discarding the id would throw away the
only handle to a possibly-live hook.

Because `status` survives archiving, **anything that keys on status alone must also check
`archivedAt IS NULL`** — the webhook matcher, the status endpoint, the cleanup candidate
query. Two queries must NOT be filtered: `alerts.js` and `reconcile.js` `reportStrandedFunds`
key on `paymentTxId` with no status predicate, and that is exactly what makes the 66-day
silent failure impossible to repeat.

Intake is rate limited (10/hour, 40/day per client address, API key exempt). With hard
deletion gone, that limiter is the only bound on the table.

### Redaction, at 180 days

The one irreversible operation in the service. It **redacts, it does not delete**: the row
keeps its index, address and derivation path, so a payment arriving years later is still
attributable and the wallet view can still explain money at a derived address. What goes
is the content — `message` (emptied, not nulled: it is `NOT NULL` in the original schema,
so `redactedAt` is the marker), `userFeedback`, `targetAddress`.

`request_events.detail` is cleared for the same request in the same pass. A feedback event
holds the customer's text verbatim and a created event holds the recipient address, so
redacting `requests` alone would leave both behind. Kind and timestamp survive.

Guarded like an archive and then some: archived only, no sign of money, past the horizon,
and **a fresh chain check first**. A funded address is reported through
`recordUnexpectedPayment` and left completely alone — if money arrived, the message is the
only record of what it was for. `REDACTION_ENABLED=false` turns it off.

What survives for study: `createdAt`, `status`, `archivedReason`, `feeRate`,
`amountToSend`, `requiredAmountSatoshis`, `messageBytes`.

## The event log

`request_events` is the durable history: `requestId, at, kind, detail`. `event_log.js` is a
different thing — an in-memory ring buffer of warnings, wiped on restart, not keyed by
request.

Two rules:

- **Writes never break or delay the caller.** Fire-and-forget, errors swallowed. This is
  called from the middle of building and broadcasting transactions.
- **Lifecycle transitions only.** The database is `journal_mode=delete` on the same
  serialized handle the money paths use, so every insert is its own fsync. Never record
  per poll, per scan, or inside a loop.

Read it with `GET /api/admin/requests/:id/events`.

## The wallet view

`wallet_scan.js` derives addresses and asks a block explorer what it sees. It never
signs and never spends — keep it that way. If a spend endpoint is ever added to
`routes/wallet.js`, that file becomes a money path and needs the locking and idempotency
care that `refund.js` has.

The seed uses three branches under `m/84'/0'/0'`:

| Branch | What is there |
|---|---|
| `/0/i` | one payment address per order; a balance here is undelivered customer money |
| `/1/i` | change from each published message — the service's actual earnings |
| `/2/0` | the treasury, which pays for self-funded and free messages |

Electrum and Sparrow scan only `/0` and `/1`, so the treasury is invisible to them. That
is why the panel can scan an arbitrary path, and why the earnings on `/1` were unseen
before this existed.

Three things here are load-bearing:

- **Topping up the treasury must go to `/2/0` exactly.** `treasury.js` spends from that
  one address and no other, so the branch carries `fixedReceiveIndex: 0` and the panel
  offers that address rather than a fresh one. A "next unused" address would be money
  the free-proof service cannot reach.
- **The receive branch is scanned past the highest index ever issued**, not just to the
  gap limit. Abandoned orders leave unused indices — index 61 was issued and deleted
  unfunded on 2026-08-06, and this wallet already has gaps wider than 20 — so a plain gap
  scan walks straight past later addresses that may hold a customer's money.
- **Scanning must never cost the money paths their API budget.** BlockCypher bills each
  address in a multi-address request separately, so one scan returned twenty `429`s and
  spent the allowance the webhooks depend on. Balance lookups therefore go to the Esplora
  hosts only. Do not "optimise" this back to BlockCypher batching.

**Explorer access from this network, as found on 2026-10-03** (the panel had shown 40
addresses with figures up to 52 days old):

- **mempool.space** resolves to seven servers and one of them, `103.165.192.204`, never
  accepts a TCP connection from here — and the router lists it first. Node before 20
  connects only to the first address, so every request timed out (4 of 4 measured). This
  is what the old note "times out most of the time" was. `config.js` now turns on
  `net.setDefaultAutoSelectFamily` (500 ms per address), and the same requests answer in
  ~1 s via `.205`/`.206`. Curl never showed it: it moves on by itself.
- **blockstream.info** answers this whole connection — the Pi and the Mac share one public
  IP — with `429 Too Many Requests`, without a Retry-After. Nothing else on the Pi calls it;
  it is SatWire's own lookups, and the wallet view is the heaviest of them.

So reads now ask **mempool.space first** (`ESPLORA_ONLY`, the treasury UTXO read, the
outspend check in `signedTxFate`), and the cooldown still demotes whichever host
misbehaves. Broadcasts keep their own order — BlockCypher first. And the wallet view asks
less: the change branch is no longer walked, it is looked up at exactly the indices a paid
on-chain order can have used (`loadRequestIndex` → `changeIndices`), and the treasury at
`/2/0` only. Measured on the live wallet after the change: a full Refresh is 160 lookups
(receive 140, change 19, treasury 1) where the walks had made it roughly 290, and it
finished complete in 29 s with nothing stale. The receive branch is most of it and is
walked on purpose — a late payment can land on any index ever issued.

**The scan now runs on a timer — 2026-10-28.** Both caches expire after
`WALLET_CACHE_TTL_MS` (10 minutes) and the overview cache lives in memory, so it dies with
the process: before this, the first visit after any quiet spell — and every first visit
after a restart or deploy — paid for the whole ~160-lookup pass and waited about 29 s for
it. `server.js` `warmWallet` re-reads the wallet every `WALLET_WARM_INTERVAL_MS` (6 h,
four times a day), starting `WALLET_WARM_DELAY_MS` (2 min) after boot rather than at boot,
for the same reason the confirmation watch does not run at startup: reconciliation is
already talking to providers while the service comes up.

Three properties keep it harmless: it calls the same read-only `scanWallet` the panel
calls, so it can never spend; it passes `refresh: true`, because a warm pass that honoured
the cache would return the cached answer and refresh nothing; and an overlapping pass is
skipped, not queued, so a scan that outlives its budget cannot double the provider load.
It inherits the Esplora-only rule from the balance lookups — if that ever changes, this
job becomes four BlockCypher bursts a day on top of everything else.

**That demotion is opt-in, and broadcasts must never use it** — see the note in
`tryProviders` about who gets to declare a transaction invalid. A wallet scan tripping a
rate limit must not be able to reshuffle that.

A scan is bounded by `WALLET_SCAN_BUDGET_MS`. Past it the scan stops, falls back to the
last known figures, and reports `incomplete`. This matters: it runs inside an admin HTTP
request, and with one Esplora host rate-limiting while the other times out, an unbounded
scan spent over a minute failing.

A balance that could not be read is never rendered as zero. The last known figure is kept
in memory and in `system_settings.wallet_balance_cache`, shown with its age, and the
response carries `incomplete` / `staleCount` so the panel can say so plainly.

## How the site is served

**2026-08-12 — `http://satwire.io/` answered 200 with the whole page and no redirect.** Found
by audit, never exploited. On a page whose entire job is to display a Bitcoin address a
customer then pays, a plaintext leg is something anything on the path can rewrite. There was
also no `Strict-Transport-Security`, so a browser had no reason to prefer TLS next time.

`http_hygiene.js` holds the three middlewares that now sit in front of everything. They live
in their own module for one reason: **requiring `server.js` opens the production database and
binds a port**, so nothing declared inside it can be tested. Same reasoning as `schema.js`.

Three details in `forceHttps` are load-bearing:

- **Only `GET` and `HEAD` are redirected.** A 301 is allowed to drop a request body, and
  `routes/webhook.js` receives unauthenticated BlockCypher POSTs — losing one loses a
  customer's payment event.
- **Only an explicit `x-forwarded-proto: http` redirects.** Absent, empty, `HTTP`, or a
  comma-joined list all mean *we do not know*, and guessing wrong is a redirect loop that
  takes the site down. Cloudflare's tunnel sets the header; nothing else is trusted.
- **HSTS goes out only over https**, without `preload` and without `includeSubDomains`. Both
  are far harder to walk back than they are to turn on.

**Caching is decided per request, from the query string — not per file type.** Assets are
versioned by hand (`app.js?v=13`), so a long `max-age` is correct for a URL carrying `?v=`
and for the SHA-pinned codec under `/vendor/`, and wrong for everything else: an unversioned
file cached for a week is a file you cannot fix for a week. HTML is never long-cached
whatever the URL says — `index.html` is what carries the next `?v=N`.

**`robots.txt` is Cloudflare's, not ours.** The origin 404s on it; the edge injects a
1,248-byte Content Signals file with zero actual directives, which under RFC 9309 means
everything is allowed. That is the right policy here, so there is deliberately no
`robots.txt` in the repo. **Do not add a `Disallow: /admin`** — that file is public, so the
line advertises the path to exactly the scrapers it is meant to hide it from, and no scanner
reads it anyway. `noIndexAdmin` sends `X-Robots-Tag` instead, as a header so it covers
`admin.js` and not just the HTML.

Neither of those is a security control. The one that is went in on **2026-08-12**: a Cloudflare
Access application now covers `satwire.io/admin`, so `/admin`, `/admin/` and `/admin/admin.js`
all 302 to a Cloudflare login. Anonymously fetching `admin.js` returns 0 matches for
`requireAdmin`, `adminPassword` or the refund route, where it used to return 51 kB of source.

### Since 2026-10-03 the admin is not on the internet at all

SatWire is run from the **bookkeeping app** on the Pi (repo `NetWorthTracker`, page `/satwire`,
port 4001, reachable over the LAN or WireGuard only). Its backend calls `/api/admin/*` on the
host's port 3000 with the admin password, which it holds server-side; the browser never sees
it. So nothing needs the open path any more, and `http_hygiene.js` **`adminFromHomeOnly`**
closes it: `/admin` and `/api/admin` answer **404** to any request that

- carries `cf-connecting-ip` or `cf-ray` — every request through the tunnel does; Cloudflare adds
  them at the edge and a client cannot strip them — or
- comes from a peer address that is not private (LAN, VPN, Docker, loopback): a port forward or
  an IPv6 route nobody meant to open.

It is mounted **first** in `server.js`, **on every path**, and recognises the admin by
`isAdminPath`: the path decoded, backslashes turned into slashes, normalised and lowercased.
A raw prefix mount (`app.use(['/admin', '/api/admin'])`, the first version) was bypassed through
the tunnel by `/%2Fadmin/admin.js`, `//admin/…`, `/%61dmin/…` and `/js/%2e%2e/admin/…`: the
general `express.static(FRONTEND_DIR)` decodes and normalises on its own and served the panel's
source (no data, but every admin route by name). `site_delivery.js` section 13 runs the real static
server against those paths. The bearer check below still runs for everything the gate lets
through; the two are separate locks.

Two things the gate made necessary:

- **`clientIp` ignores `X-Forwarded-For`.** Admin requests never carry `cf-connecting-ip` now, so
  the old fallback chain ended at `X-Forwarded-For` — whatever the client typed. A LAN device could
  rotate it for unlimited password guesses, or claim the bookkeeping app's address and lock it out.
  Without Cloudflare's header the socket address counts.
- **Port 3000 is published on IPv4 only.** On `[::]` Docker relays an IPv6 connection into the
  container from the bridge gateway — a private address that passes the gate. The Pi has no global
  IPv6 today, which is exactly when nobody would notice it changing. The tunnel reaches the app on
  the compose network (`webapp:3000`), the bookkeeping app through `host.docker.internal`.

The old panel still works from inside the network (`http://<pi>:3000/admin`) and is kept as a
fallback. The Cloudflare Access application on `satwire.io/admin` described below is now
redundant — the origin answers 404 behind it either way — and can be removed or left.
**If the admin ever has to be reachable from the internet again**, that is a decision, not a
fix: remove the mount and re-read the rest of this section first.

### Access does NOT cover the admin API, and that is deliberate

`/api/admin/*` is **not** in the Access application. Putting it there would hand the panel's own
`fetch()` calls a Cloudflare login page instead of JSON. So:

**The bearer password is still the only thing in front of every endpoint that moves money.**
`GET /api/admin/requests` answers `401` to an anonymous request and does *not* redirect —
that 401 is the password, not Access. Access locks the anteroom; the password locks the safe.
Do not "simplify" it away because Access exists.

The token is kept in **`sessionStorage`, never `localStorage`**. The value stored is the admin
password itself — it is sent verbatim as the bearer — so this is a real choice, not a detail.
It survives a reload, which was the actual annoyance, and is never shared between tabs or synced
between machines.

**It is not, however, "gone when you close the browser".** Chrome and Firefox both write
sessionStorage into the browser profile so that tab restore and crash recovery work, so the
password can sit there in cleartext and can come back after a restart. localStorage would still
be worse — permanent and shared across every tab — but do not restate the stronger claim. The
**Forget password** button is what actually drops it, and it blanks the panel too: customer
messages, payload thumbnails, derived addresses and wallet balances are already rendered, and
they are exactly what you are trying not to leave up.

### The password can no longer be guessed for free

Until 2026-08-12 `requireAdmin` would answer an unlimited number of guesses, from the open
internet, with no counting. Now: **5 failures per client address per 15 minutes**, then `429`
with `Retry-After` until the window slides.

Five things about it are deliberate:

- **Per address, never global.** A global counter would let anyone on the internet lock the
  operator out of their own money by guessing wrong five times — turning a brute-force defence
  into a denial-of-service handle.
- **While locked, the password is not compared at all.** Cheaper, and the response timing then
  says nothing about the guess. The observable proof is that even the *correct* password gets a
  429 while locked.
- **A correct password clears the bucket.** Otherwise an operator who mistyped four times and
  then got it right stays four failures from a lockout for the next quarter of an hour.
- **The 503 "no password configured" branch is checked first and never counted.** A misconfigured
  server is not somebody guessing, and counting it would lock the operator out the moment the
  password was finally set correctly.
- **Telegram gets one message per lockout**, not per blocked request. What guarantees that is the
  429 branch returning before the counter is touched again — the `count === MAX_FAILURES` test is
  belt and braces. A *fresh* lockout after the window does notify again, and should.

The bucket is in memory, so a restart clears it. That is a real weakness against a patient
attacker and a deliberate trade: this is a money database on `journal_mode=delete`, and an fsync
per failed login attempt is a much better denial-of-service target than the thing it defends.

`clientIp` moved from `routes/api.js` to `http_hygiene.js` for this — the intake limiter and the
auth throttle must bucket identically, and two copies of "who is this" is how they stop.

**A guard that returns silently is worse than no guard.** `fetchAlerts` and the wallet scanner
both used to `return;` when there was no token, above the button-disable and above every write —
so the Refresh button did nothing and the previous alert list stayed on screen. A panel whose job
is showing stranded customer money must not assert "all clear" from a stale render.

**A rejected token is cleared in one place.** 14 call sites send the token and exactly two ever
looked at a `401`. That was survivable while the token lived in memory and died on reload;
persisting it means a mistyped or rotated password would stick and the other 12 calls would fail
silently for as long as the tab stayed open. `fetch` is therefore **shadowed inside the
`DOMContentLoaded` closure** — `window.fetch` is untouched — and forgets the token on any `401`
whose URL contains `/api/admin`. A 401 from anywhere else means nothing about this password and
is ignored. If you add a call site, you get this for free; if you replace the shadow with the
global, you lose it silently.

`?v=N` on `admin.js` and `admin.css` must be bumped whenever either changes. They are now
long-cached like every other versioned URL, and Cloudflare caches them at the edge too — a
change without a bump is invisible for a week. That has already happened once: after the
2026-08-12 deploy the edge still served `admin.js?v=2` with the pre-deploy headers, and bumping
the version was the fix that needed no dashboard.

## What the page says it is

Until 2026-08-12 the page had 149 indexable words and the strings `blockchain`, `OP_RETURN`
and `on-chain` appeared **zero** times. It could not rank for what it does because it did not
say what it does. The wall does not help: it is rendered by JavaScript from `/api/wall`, so a
crawler that does not execute scripts saw nothing of it.

What was added, all static:

| | |
|---|---|
| `<title>` / description / `h1` | now name Bitcoin, the blockchain and `OP_RETURN` |
| A "What SatWire does" section | ~500 words: what it is, a price table, five steps, six Q&A |
| `<noscript>` | a visitor with JS off gets a sentence instead of a dead form |
| canonical, Open Graph, Twitter tags | a shared link produced no card at all before |
| `favicon.svg` / `.png` / `apple-touch-icon.png` / `og.png` | `/favicon.ico` was a 404 on every visit |
| JSON-LD `WebApplication` | no rich result — Google wants a rating for that, and inventing one is a lie |

**Every number in that prose is real** and `site_delivery.js` is not what keeps it that way —
a human is. The limits come from `/api/config/limits` and the picture sizes from the measured
ladder in *Image payloads* above. The JSON-LD states only the 3,000-sat service fee, because
the network fee on top depends on the mempool and a `price` the service cannot hold would be
a lie in machine-readable form.

**Lightning, as the page states it (2026-10-02):** paid over Lightning a message is broadcast
within seconds; on-chain, only after the payment's first confirmation (`routes/webhook.js`
requires `confirmations >= 1`), about ten minutes on average. An invoice is valid for 30
minutes (`LN_INVOICE_EXPIRY_SECONDS`). Lightning costs a few sats more than on-chain — the
treasury estimate's 4-vByte margin — and saves the customer the fee of sending an on-chain
payment. The title is deliberately unchanged: `site_delivery.js` caps it at 60 characters,
and the 51 it has are spent on the phrase people search for. Lightning is carried by the
description, the social cards, the body, the FAQ and the JSON-LD `featureList`.

The same pass found the explainer still saying "2,000-sat fee" in two sentences while its
tables had moved to 3,000. **When the service fee changes, grep the pages for the old number** —
the tables were updated and the prose was not.

The PNG assets are generated by `tools/render_icons.py` and `tools/render_og.py`, which draw
the mark from `frontend/favicon.svg` as geometry and encode it with `zlib` — this machine has
no rasteriser, no ImageMagick and no headless browser. `tools/` sits outside `frontend/` on
purpose: `express.static` serves that directory and nothing else should end up in it.

**`?v=N` must be bumped on both the CSS and the JS whenever either changes**, or a returning
visitor keeps the old file for a week now that versioned URLs are cached.

## SatWire Christmas — gift cards

A painted A5 card with a scratch-off QR code. The giver pays with their own bitcoin, the
service **holds** it, the recipient scans the code and is paid; the giver's message is
published at that moment. **`CHRISTMAS_PLAN.md` holds every decision the operator made and
the phases still to build. Read it before touching any of this.**

**Built and live, switched off (2026-11-20):** a gift can be ordered, paid and **held**
(phase 1), and then **claimed** by its recipient or **locked and taken back** by its giver
(phase 2), its card can be paid for by credit card through Stripe (phase 3 — built, but
**not offered** until this service has its own Stripe webhook secret), and the pages exist
(phase 4): the shop, the giver's order page, the print-at-home card, the page a card's QR
code leads to, and the operator's gift list. All of it answers 404 until the product is
switched on. What is left is the rehearsal on mainnet and the things only the operator
can supply (`CHRISTMAS_PLAN.md`, "Open before the product is switched on").

To look at the pages while it is off: `tools/christmas_demo.sh start` runs a throwaway copy
on port 3999 with an empty database and the public test mnemonic.

- **Never build in the live checkout.** `backend/` is bind-mounted, so a file changed here
  is loaded by the next restart, tested or not. Later phases are built on branch
  `christmas` in the git worktree `~/sw_christmas_wt` and reach this tree by a fast-forward,
  immediately before the suites and the restart.
- **The one hard rule of the second half:** a payout or a return whose outcome is unknown is
  never put back to `gift_held`. A held gift can be claimed over Lightning, so that is how
  one gets paid twice. See *Claiming and taking back* below.

It is off in production: `CHRISTMAS_ENABLED` defaults to false, and `/api/christmas/*`
answers 404 without it.

### What a gift is in the database

An ordinary `requests` row, plus a `gifts` row (`schema.js`) for what the order needs beyond
the money. Two things make the request row a gift:

| | |
|---|---|
| `giftId` | points at the `gifts` row. Written by the **same INSERT** that creates the row (`queue.js`), so a gift never exists as an ordinary order, not even for a moment |
| `amountToSend` | the gift, in sats — with **no `targetAddress`** until it is claimed. Both builders pay a recipient only when there is an address, so until then it is a record, not a payout |

**The money state is the request row's `status`, never a column on `gifts`.** One source of
truth, and every existing guard keeps applying.

### How a paid gift is kept from being published

A new status, **`gift_held`**, and one string: `gifts.PAID_STATUS_SQL`.

Every statement that records a payment takes the row's new status from that string —
`'gift_held'` when `giftId` is set, `'payment_confirmed'` otherwise. There are **three** such
statements (`routes/webhook.js`, the status poll's self-heal in `routes/api.js`,
`lightning.js` `recordPayment`), and a gift that reached `payment_confirmed` through the one
somebody forgot would be published by the next reconcile pass with its money unclaimed.
`christmas.js` (tests) reads all three files and fails if one stops using the string.

`reconcile.js` selects everything it publishes, retries or refunds by an **explicit status
list**, and `gift_held` is on none of them. That — not a flag, and not `CHRISTMAS_ENABLED` —
is what holds a gift. **If you add a pass to `reconcile.js`, select by status the same way.**

Switching the product off stops *new* gifts and nothing else. Whether a payment is held keys
on the row's own `giftId`, so a gift ordered before the switch and paid after it is still
held. Same shape as `LIGHTNING_ENABLED` / `LIGHTNING_CONFIGURED`, and for the same reason.

### The price, and why it is not `queue.js`'s

`gift_pricing.js`. A gift is paid for today and paid out up to a year later, to an address
or a wallet nobody knows yet, so the price is fixed for the **dearest way it could be
claimed**:

| The recipient picks | What it costs then |
|---|---|
| on-chain | one transaction: message + an output to them, priced at the largest standard output (43 vBytes, P2TR/P2WSH) |
| Lightning | phoenixd pays them (0.4 % + 4 sat) and the message goes out in a transaction of its own |

The **reserve** is the larger of the two at the fee rate the giver chose, charged on top of
the gift. Fees never reduce the gift, and there is no service fee: what a cheaper path
leaves over is the service's.

| Gift | Reserve, 40-byte message, paid on-chain | Which path sets it |
|---|---|---|
| 25,000 sats at 2 sat/vB | 432 sats | Lightning payout (104) + message-only transaction (328) |
| 50,000 sats at 2 sat/vB | 532 sats | Lightning payout (204) + message (328) |
| 1,000,000 sats at 2 sat/vB | 4,332 sats | Lightning payout (4,004) + message (328) |
| 50,000 sats at 10 sat/vB | 2,070 sats | the on-chain claim (207 vBytes) |
| 50,000 sats at 2 sat/vB, 280-byte message | 1,020 sats | Lightning payout + message |

Paid over Lightning the same gifts cost 2 sats more at 2 sat/vB: the treasury builder's
estimate is one vByte larger.

Three things about it are load-bearing:

- **Each rail is priced from its own builder's estimate, safety margin included.** An
  on-chain payment is later spent by `op_return_creator.js`
  (`estimateOpReturnTxVBytes`, now exported for exactly this); a Lightning payment by the
  treasury (`estimateTreasuryVBytes`). `queue.js` quotes four vBytes below what
  `op_return_creator.js` spends and survives on the 3,000-sat service fee. A gift whose card
  is paid by credit card has no such cushion — the bitcoin payment is exactly gift + reserve
  — and a reserve one vByte short fails `insufficient_payment` at claim time, a year after
  the money was taken. The suite builds and signs **324 real transactions** out of gift +
  reserve alone to hold this.
- **The claim step must refuse any address whose output is larger than 43 vBytes** (a future
  witness version). The price does not cover it.
- **The EUR rate is the server's** (`eur_rate.js`, at most ten minutes old). A rate that
  cannot be read is a refusal, never a guess. A wrong one can cost at most the card
  (17.50 EUR), never the gift, and no module that builds or broadcasts may require
  `eur_rate.js`. **Four sources — Kraken, Coinbase, Bitstamp, mempool.space — asked at
  once, and two of them must agree within 2 %.** It began with mempool.space alone, and
  from this machine mempool.space times out most of the time: the first run of a real
  instance refused every order paid in bitcoin, which no test with a stubbed source could
  have shown. Now a source that hangs costs no time (the answer is ready as soon as two
  agree), and a source that is wrong cannot set the price alone.

### A Lightning-paid gift needs the treasury to hold the whole gift

A Lightning payment leaves no UTXO. If that gift is later claimed on-chain, **the treasury
pays it out, gift included.** So at intake `canFund` is asked for gift + fee, and
`treasuryReserved` keeps counting that for as long as the gift is unclaimed
(`lightning.js` `rowTreasuryCost`). A treasury that cannot cover it refuses Lightning for
that gift and the giver pays on-chain instead.

This needs a ceiling the rest of the treasury must not get: `GIFT_TREASURY_MAX_SPEND_SATS`
(the maximum gift + the ordinary 250,000) is passed to `canFund` for a gift **only**. An
ordinary order is still held to `TREASURY_MAX_SPEND_SATS`. The room it adds is for the
gift, not for fees: a gift whose claim *fee* alone exceeds the ordinary ceiling (a
1,120-byte message at 500 sat/vB is 646,000 sats) is refused over Lightning at intake and
accepted on-chain, where the giver's own payment carries it. `treasury.js` itself still
enforces the ordinary ceiling when it spends, so `lightning.js` `fulfilOnce` hands it a
ceiling raised by **exactly this gift's own payout, for this one transaction** — a gift
already paid over Lightning (recipient value 0) and every ordinary order keep 250,000.

### Codes

The claim code (under the scratch field) and the giver's order link are **derived, never
stored**: HMAC-SHA256 of the gift id under `GIFT_CODE_SECRET`, 128 bits, base64url. The
table holds only their SHA-256, so a copy of the database can neither redeem nor take back
a gift, and a card can still be printed again. **The secret must never be printed, logged
or changed once a gift exists** — changing it orphans every card already posted.

### What else had to learn about held gifts

| Where | What |
|---|---|
| `reconcile.js` `reportStrandedFunds`, `alerts.js` | a held gift matches "money in, nothing out" by design, for up to a year. Excluded — but only while it is **both** a gift and `gift_held`; an underpaid or withdrawn-then-paid gift is reported like any order. The exception is the one place those two queries are filtered at all |
| `reconcile.js` `reportHeldGifts` | counts them on every pass (`gifts held: N (M sats)`), so they are never invisible either |
| `alerts.js` | `gift_expired` (info) once a held gift's code has run out — nothing returns it automatically, the giver takes it back; `gift_record_missing` (critical) for a held row with no `gifts` row |
| `routes/admin.js` | **Fulfil** and **Refund** both refuse a held gift with a 409 and no override. Fulfilling one would publish the message early and send the gift to the service's own change address |
| `wall.js` `WALL_WHERE_SQL` | `giftId IS NULL`. A gift is never on the wall, whatever its flags say |
| `cleanup.js`, `webhook_reconcile.js` | a held gift's two BlockCypher hooks are retired: its payment has arrived, and holding them for a year would spend the allowance new orders need |
| `cleanup.js` → `gifts.redactAbandonedShipping` | the postal address of an unpaid, closed gift order is cleared in the next retention pass. A home address does not get the 180 days a message does |

### Claiming and taking back (`gift_claims.js`)

A held gift is real money with nowhere to go. `gift_claims.js` is the only file that gives
it a destination, and **every way out starts with one conditional `UPDATE`** that only a
row still in `gift_held`, with no payout on record, can pass (`HELD_ROW_SQL` plus
`CLAIMABLE_GIFT_SQL` or `RETURNABLE_GIFT_SQL`). Whoever loses that race writes nothing and
pays nothing. `claimObstacle` runs first, but only to give the recipient a reason — the
statement is the authority, and the suite proves it by handing a claim a stale read.

| Way out | What happens |
|---|---|
| Claim, on-chain | The row gets its `targetAddress` and moves to `payment_confirmed`. From there it is an ordinary paid order: the transaction that carries the message pays the gift. `op_return_creator.js` for a gift paid on-chain, the treasury for one paid over Lightning. **No new builder** |
| Claim, Lightning | `gift_paying` → phoenixd pays a Lightning address, or an invoice for **exactly** the gift → the payout is written to `gifts.payoutRef` **first** → `amountToSend = 0`, `payment_confirmed` → the message is published alone, with no recipient output |
| Take back | `gift_returning` → **exactly the gift, the way it was paid** → `refunded` with `refundTxId`. On-chain: its own small builder (`returnOnchain`) — the gift to the address the giver names, the rest to this order's change address `m/84'/0'/0'/1/<index>`, **no `OP_RETURN`**, at the giver's own fee rate. Lightning: phoenixd pays the gift back. The card price and the unused reserve stay |

A claim needs the gift unlocked, its card paid, its start date reached and its expiry not.
A take-back needs none of that: locked, expired and not-yet-redeemable are what it is for.

**Four statuses only a gift has**, beside `gift_held`:

| Status | Meaning | Who moves it on |
|---|---|---|
| `gift_paying` | a Lightning payout to the recipient is in flight | the worker; `reconcile.js` after `STUCK_LOCK_MS` → `gift_payout_unknown` |
| `gift_payout_unknown` | phoenixd could not say whether it paid | **a human** |
| `gift_returning` | a return to the giver is in flight | the worker; `reconcile.js` → `gift_return_unknown` |
| `gift_return_unknown` | the return may or may not have gone | **a human** |

**An unknown outcome is never retried and never reverted.** A held gift can be claimed over
Lightning; a gift put back on hold after a payment that did go through gets paid twice.
That holds for an on-chain return too — the transaction cannot pay twice by itself, but the
held row could be claimed over Lightning as well. What counts as *known*:

- **Definitely failed → held again:** phoenixd answered with a reason, and the reason is
  not "already paid" or "already in progress" (`lightning.classifyRefundFailure`); or every
  broadcast host refused the transaction on its merits, with no input spent and no host
  that merely timed out (`chainProviders.mayHaveBeenAccepted`); or the chain could not even
  be read before anything was signed.
- **Everything else → unknown:** a dropped connection, a timeout, a 5xx, "inputs already
  spent", an exception after the broadcast began, a payment output that is no longer at its
  address, a lock whose worker died.

**The operator's way out** (`routes/admin.js`, bearer password, home network only — there is
no button for these in the admin panel yet; they are called by hand):

| | |
|---|---|
| `POST /api/admin/gifts/:requestId/resolve-payout` | `{ outcome: 'paid', paymentHash? }` records the payout and publishes the message alone; `{ outcome: 'not_paid' }` holds the gift again. Look at phoenixd's outgoing payments first |
| `POST …/resolve-return` | `{ outcome: 'returned', reference }` (the txid, or `ln:<hash>`) → `refunded`; `{ outcome: 'not_returned' }` holds it again — for an on-chain gift only if the chain still shows its payment unspent, unless `force: true` |
| `POST …/release` | a claim whose transaction **failed for good** goes back on hold, to be claimed again or taken back. Refused if the gift was paid over Lightning (`already_paid` — fulfil it instead), if a signed treasury transaction is unaccounted for, or if the failure means the payment may be spent |

**A gift that has been held is never refunded to its payer.** The payer's address is where
the giver happened to pay from — often an exchange's — and the gift may already be with
its recipient. Four places refuse, each on its own: `request_service.js` attempts no
auto-refund for a gift row; `refund.js` allows a gift only from `GIFT_REFUNDABLE_STATUSES`
(`pending_payment`, `payment_detected` — an underpayment, or a payment after cancelling);
`reconcile.js` `refundStrandedRequests` selects `giftId IS NULL`; and the admin's Refund
answers 409. A claimed gift whose transaction fails stays `op_return_failed`, is alerted,
and a human fulfils or releases it. The alert says which: if `payoutRef` is set the gift is
**already paid** and only the message is missing — fulfil, never release.

**Lightning at a claim is offered only if phoenixd can pay it** (`lightningCanPay`: balance
≥ gift + 0.4 % + 4 sat). A gift paid on-chain put nothing into phoenixd, so this is the
node's own float. "No" is never a failed claim: a 503 `lightning_unavailable`, the gift
still held, on-chain still offered.

**A recipient address is one of the five standard types**, recognised by the script's own
shape (`standardRecipientScript`). bitcoinjs also decodes future witness versions; the
reserve was never priced for those.

**The recipient's view** (`publicClaimView`) is a whitelist: state, amount, message, motif,
dates, which rails are open. Nothing about the giver, the payment or the order link, and no
message once the gift has gone back. A gift that is not paid and confirmed does not exist
to its claim code — the same 404 as a wrong code.

**Limits, per client address** (chosen without asking the operator; cheap to change in
`routes/christmas.js`): ten wrong claim codes per ten minutes, and twenty claim or
take-back attempts an hour. The codes' 128 bits are what protect a gift; these only stop
guessing from being free.

**Not done:** the admin panel has no buttons for the three gift actions, and neither it nor
Kommando knows the four new statuses (Kommando's Refund button is refused by the server,
which is safe but not helpful). Both belong with the pages, before the product is switched on.

### The card by credit card (`stripe_card.js`)

**Stripe sells the card — never bitcoin.** The paper, the print and the postage, for euros.
The gift is always the giver's own bitcoin, paid the ordinary way. An order with
`cardPayment: 'stripe'` is therefore **two payments, in either order**: bitcoin for gift +
reserve (no card price in sats, so no EUR rate is needed), and a Stripe Checkout for the
card. It can be held with the card unpaid, but not claimed: every claim statement requires
`gifts.cardPaidAt` (`gift_claims.js`). The bitcoin payment stamps `cardPaidAt` only for a
card paid *in bitcoin* (`gifts.onHeld`).

`stripe_card.js` writes exactly one thing that matters, `gifts.cardPaidAt`, through **one
conditional `UPDATE`**. It requires no module that builds, signs, broadcasts, pays or
refunds, and none of those requires it — the suite checks both directions.

| | |
|---|---|
| The giver pays | `POST /api/christmas/order/:token/card-checkout` answers with a Checkout URL: one-time, **card only**, EUR, the price fixed on the gift row, `SATWIRE` on the statement, payable for two hours. The page redirects to it |
| At most one payable page per gift | an open session is handed back again; one about to run out is **expired at Stripe first**, then a new one is made; if Stripe cannot be asked, or the old one cannot be expired, **nothing new is made** (503). Two payable pages is how a card gets paid twice. One caller at a time per gift |
| Stripe says it was paid | `POST /api/webhook/stripe`. **A webhook body is a doorbell.** Its signature is checked (`Stripe-Signature`, HMAC-SHA256 over `<t>.<raw body>`, five minutes' tolerance), and then only an event id and a session id are read from it. Whether the card is paid is asked of Stripe with our own key (`getSession`) and decided by `sessionPaysGift`: paid, in EUR, **exactly** the card's price, one-time, in the key's own mode, and carrying this gift's id in metadata only our key could have written |
| The webhook never arrives | the giver's page and the recipient's page both ask Stripe themselves (`syncCard`): at most once per gift every 20 seconds, never an error for the page. A recipient is not turned away because a webhook went missing |
| Stripe cannot be reached when the webhook rings | **503**, nothing recorded and nothing remembered, so Stripe's redelivery counts |
| The same event again | `stripe_events` (Stripe's event id) makes it a no-op before any lookup. It is not what prevents a double record — the conditional `UPDATE` is |
| A second payment for one card | changes nothing on the gift, is written to the history (`gift_card_paid_twice`) and sent to the operator, who refunds it in Stripe. **This code cannot refund**: the only Stripe paths it knows are Checkout sessions |
| The gift is taken back | exactly the gift goes back. The card price stays, by the operator's decision; nothing calls Stripe |

**The Stripe account is shared with another product (Bubby).** Its webhook receives our
events and ours receives its. Every session made here carries `metadata.kind =
'satwire_gift_card'` and `metadata.satwire_gift`, and deliberately **none of `user_id`,
`strategy_id`, `tier`** — those are what Bubby's handler acts on (checked against
`~/code/snp/routers/subscriptions.py`, 2026-11-20). Every event without our `kind` is
answered 200 and not touched: no lookup, no row. **Do not add a metadata key without
reading Bubby's handler first.** The Checkout page and the card statement show the
*account's* name with `SATWIRE` appended; see the rehearsal.

**Nothing about the giver goes to Stripe**: not the message, not the name or the postal
address, and above all not the order link — it is a capability. `success_url` is the bare
`/christmas/order?card=paid`; the page finds its own order again. The gift id that does go
is a row id; the codes are derived from it under a secret Stripe never sees.

**Offered only when configured:** `CARD_CHECKOUT_CONFIGURED` needs `STRIPE_SECRET_KEY`
*and* `STRIPE_WEBHOOK_SECRET`. Without both, `/config` lists only `bitcoin`, an order with
`cardPayment: 'stripe'` is refused with `503 card_payment_unavailable` **before anything is
created** — a gift whose card can never be paid for must not take the giver's bitcoin —
and the webhook answers 404. The webhook and the Checkout endpoint are gated on the
secrets, **not** on `CHRISTMAS_ENABLED`: a card paid after the product was switched off is
still recorded. `STRIPE_API_BASE` is a constant, not an environment variable: the key is
sent to `api.stripe.com` and nowhere else.

**The operator is told** (Telegram) when a card is paid, and when one is paid twice.
`alerts.js` raises `gift_card_unpaid` (info) for a gift held a day with its card still
unpaid: not redeemable, and for a posted card, not to be posted.

**Not done:** nothing tells the operator about a card that was paid for an order whose
bitcoin never came (the order is archived unpaid after a week like any other; the card
payment stays in Stripe until refunded by hand). Decide in phase 4 whether the order page
should make the giver pay the bitcoin first.

### The API (`routes/christmas.js`, mounted at `/api/christmas`)

| | |
|---|---|
| `GET /config` | limits, prices, options — for the page |
| `POST /quote` | the price of one order; creates nothing |
| `POST /gift` | the order. Validate → price → (Lightning) treasury check → rate limit → write rows → **only then** an address or an invoice |
| `GET /order/:token` | the giver's view, with what they can still do (`canLock`, `canTakeBack`, `takeBackVia`). Needs only `GIFT_CODE_SECRET`, not the switch, so a gift sold yesterday is still reachable when the product is off today |
| `POST /order/:token/lock`, `/unlock` | stop the gift from being claimed, and allow it again. Idempotent |
| `POST /order/:token/take-back` | `{ destination }` — a Bitcoin address for a gift paid on-chain, a Lightning address or an invoice for exactly the gift for one paid over Lightning |
| `POST /order/:token/card-checkout` | the URL of a Stripe Checkout page for the card (see above). 409 for a card paid in bitcoin, already paid, or an order that is closed |
| `GET /order/:token/print` | the print-at-home card with its claim link and QR code (see *The card and the pages*) |
| `GET /claim/:code` | the recipient's view |
| `POST /claim/:code` | `{ method: 'onchain', address }` or `{ method: 'lightning', destination }`. **202** with `state: 'checking'` means the outcome is with the operator: accepted, not finished |

Everything about a gift that already exists needs only the secret, never the switch:
switching the product off must not strand a card that is in the post.

`POST /api/webhook/stripe` (in `routes/webhook.js`) is the one Christmas endpoint outside
this router.

### The card and the pages

**The link on a card is `https://satwire.io/g#<claim code>`** (`gifts.claimUrl`). **This
format is printed on paper: changing it orphans every card already made.** The code is in
the *fragment*, which a browser never sends to a server, so opening the link puts the code
in no access log and no `Referer`; the page reads it and asks the API. The giver's order
link works the same way (`/christmas/order#<link>`).

**Who is ever handed a claim code** — exactly two callers, both through `gifts.printView`:

| | |
|---|---|
| `GET /api/christmas/order/:token/print` | the giver of a **print-at-home** card (option B), and only while a card may exist: both parts paid, not redeemed, not taken back (`gifts.isPrintable`). The giver of a posted card is refused (`409 posted_card`) — we print that one |
| `GET /api/admin/gifts/:requestId/print` | the operator, under the same condition, with the address to post it to |

Both answer with the card's content and the claim link as a QR code drawn by the server
(`qr.js`, error-correction level Q — the posted card's code sits under a scratch-off
sticker). The giver's order view and the operator's list never contain a code.

**The pages** (`christmas_pages.js`, mounted in `server.js` *before* the static files):

| Route | File in `frontend/christmas/app/` | Exists when |
|---|---|---|
| `/christmas` | `shop.html` — design the card, live price from `/quote`, order | `CHRISTMAS_ENABLED` |
| `/christmas/order` | `order.html` — pay, watch, pay the card, lock, take back | the code secret is set |
| `/christmas/print` | `print.html` — the print-at-home card, two A5 pages | the code secret is set |
| `/g` | `claim.html` — the recipient redeems | the code secret is set |

- The page files are **never served as files**: any spelling of a path under
  `/christmas/app/` is a 404 (`isTemplatePath`, decoded up to three times), so "off" cannot
  be walked around. A page that is off answers a plain 404 itself — `/christmas` is also a
  directory of static files, and `express.static` would redirect instead.
- The three pages that carry a code send `X-Robots-Tag: noindex` and
  `Referrer-Policy: no-referrer`. The shop is indexable.
- Each page is one file with its script inline; `gift.css` and `card.js` beside them are
  plain static files. **No page builds HTML from data** (`textContent` only — the suite
  greps for `innerHTML`), and none loads anything from another site.
- `frontend/christmas/card.js` draws a card's two sides. **One implementation**, used by
  the giver's print page and the operator's, so the card printed at home and the card that
  is posted are the same card. Its three motifs are **placeholders** until the paintings
  exist; each painting will need its own message box (`CHRISTMAS_PLAN.md`, "The card").
- The shop was generated from the approved draft (`entwurf.html`, still served, still a
  static mock-up) and is now maintained by hand. It prices nothing itself.
- Server refusals are English with a `code`; the order and redeem pages translate the
  codes into German themselves. The shop shows the server's validation text as it is.

**The operator's side** — `frontend/admin/gifts.html` (home network only, the admin
password, kept in `sessionStorage` under the same key as the admin panel):

| | |
|---|---|
| `GET /api/admin/gifts` | every gift with a payment (the bitcoin, or only the card), newest first, with `toPost` for a posted card that is paid in full and not yet posted |
| Print | the card, both sides, A5 — then the scratch-off sticker goes over the code |
| `POST /api/admin/gifts/:requestId/posted` `{ posted }` | stamps `gifts.postedAt`. Only option A, only once both parts are paid. "Not posted after all" clears it, unless the address is already gone |
| the three settle buttons | the endpoints of *Claiming and taking back*, with a confirmation each |

`alerts.js` raises `gift_card_to_post` (warning) for a posted card paid in full for two
days and not marked posted. **A posted card's address is cleared 60 days after it was
posted** — long enough to answer "it never arrived" — and at once for a gift taken back
before its card was posted (`gifts.redactFinishedShipping`, in the retention pass).

`formats.html` (the painter's brief, at `/christmas/formats`) is unchanged: one static
file, German, deliberately bare — the operator asked for exactly that; do not dress it up.

### To switch it on (not before the rehearsal — phase 5)

`CHRISTMAS_ENABLED=true` and a `GIFT_CODE_SECRET` of at least 32 characters in `.env`, then
`docker compose up -d webapp` — a restart alone does not re-read the environment.

For the card by credit card, additionally: in the Stripe dashboard (Developers → Webhooks)
add an endpoint `https://satwire.io/api/webhook/stripe` for the event
`checkout.session.completed` (and `checkout.session.async_payment_succeeded`), and put
**that endpoint's** signing secret (`whsec_…`) into `.env` as `STRIPE_WEBHOOK_SECRET`.
Bubby's secret belongs to Bubby's endpoint and will not verify here. `STRIPE_SECRET_KEY`
is already in `.env`; `docker-compose.yml` passes both from the next `up -d`.

## Testing

There is no test runner in the repo. Verification lives outside it, in
`/home/admin/op_returner_tests/` — **1,727 assertions across seventeen files** (counted
2026-11-20), all offline:

- `unit_harness.js` — 91. Intake validation, builder guards, sizing, dust, Taproot,
  classification.
- `provider_fallback.js` — 12. Broadcast fallback, with `axios.post` stubbed.
- `webhook_forgery.js` — 28. Proves a forged notification cannot drive a row.
- `intake_rate_limit.js` — 13. Throttling, per-client buckets, API-key exemption.
- `archive_lifecycle.js` — 80. Archive-not-delete, funded-and-kept, retirement (pending
  and settled), the rollback when a teardown cannot be confirmed, events, redaction and
  its guards.
- `webhook_sweep.js` — 39. Orphan classification, the registration-in-flight window, prune
  honesty, the BlockCypher burst limit, `deleteWebhookIds`. BlockCypher stubbed at `axios`.
- `wall.js` — 91. What the wall shows and what it must never show, the public field
  whitelists, intake opt-in, moderation, the payment QR's refusals, and the ALTER-based
  upgrade path on a database that already exists.

- `wall_votes.js` — 62. Upvotes: one per voter, IPv6 by /64, the IPv4-mapped form, undo;
  that no address is stored and the hash is keyed; only wall messages can be voted on, with
  five byte-identical refusals; the header guard; votes surviving hide/un-hide; the count in
  the listing and nothing else; cache invalidation; the rate limit, refusals included; the
  server-rendered button escaping a non-numeric count; and the shipped client and markup
  (header sent, `textContent`, version bumps, the recipient box, the dock clicking `#go`).
- `confirmations.js` — 36. The confirmation watch, its bounds, the "unreadable is not
  unconfirmed" rule, the operator alert for a transaction that never got mined, and the
  invariant that no money path reads `opReturnConfirmedAt`.
- `image_payloads.js` — 96. OP_RETURN sizing against bitcoinjs at every encoding boundary,
  stored-vs-on-chain length, quote/build agreement, estimate-never-below-real-signed-size,
  the magic-byte match, strict base64, the frontend mirror, and the treasury path's fee floor
  and relay check.
- `wall_image_render.js` — 45. The listing carries no image bytes; the payload endpoint
  refuses every row the listing refuses (hidden, archived, un-stamped, redacted, text);
  every refusal is an identical null so it is not an oracle; both queries are built from the
  same `WALL_WHERE_SQL`; and the **shipped** `wallImage` from `frontend/js/app.js` builds the
  right URL. Uses `fixtures/sample_200x200.webp`.
- `operator_view.js` — 123. What the operator and the customer can actually see: the
  hand-rolled multipart body byte for byte, every refusal `sendPhoto` makes before spending a
  rate-limit slot, one Telegram call per notification, the text fallback, the admin panel's
  allowlist checked against the wall's, the thumbnail being appended rather than interpolated,
  the details modal painting before the block explorer is asked, and the fee surcharge shown
  matching the one `queue.js` charges across all six address types, and the admin token being
  remembered in sessionStorage, restored on reload, and thrown away on a 401 from the admin API
  but not from anywhere else. Since 2026-10-26 it also checks that every lifecycle
  notification names the payment method, that NULL reads as on-chain rather than as a blank,
  and — by reading the shipped source — that all seven call sites pass it, which the
  hand-built notifier calls above cannot see; plus that the composer never trims text
  against its own fallback limit before `/api/config/limits` answers. `axios.post` is
  stubbed before `notifier.js` is required.
- `lightning.js` — 189. Lightning end to end, against the real routers and a FAKE phoenixd
  running as an actual HTTP server (so auth, form encoding and the webhook HMAC are real):
  the price covers what the treasury spends and the page shows the same price; no invoice
  the treasury cannot fund, including two orders at once; a payment believed only from
  phoenixd; webhook, poll and reconcile racing; expiry and its grace; cancel-then-pay; the
  signed transaction on the row before broadcast and every restart case; refunds paid once,
  with the unknown outcome going to a human. The fake chain models what fooled the first
  version: Esplora's status quirk, Core's "already known" only while an output is unspent,
  a silent host before a refusal, and conflicts that are or are not yet confirmed.
  **Fifty-seven bugs reintroduced, fifty-seven caught** (2026-10-02) — rerun that if you
  touch `lightning.js`, `treasury.js` or `signedTxFate`.
- `christmas.js` — 465. Gift cards, all of it, against the real routers, a fake phoenixd
  (which can refuse, run dry, or drop the connection mid-payment), a stubbed chain
  (which can time out, refuse, throw, or report its inputs spent) and a fake Stripe (which
  can be down, refuse to make or expire a session, and describe a session any way at all).
  **Ordering and holding (A–F).** The price: 324 claim transactions built and signed by the
  real `op_return_creator.js` out of gift + reserve alone, to all five address types and
  message-only, and the treasury estimate for the Lightning rail. Intake: 28 invalid orders
  each refused by `/gift` and `/quote` with nothing created — no row, no wallet index, no
  webhook, no invoice — plus the unbuilt credit-card path, an unreadable and an implausible
  EUR price, and the rate limit. Payment: the BlockCypher webhook, the status poll's
  self-heal and all three Lightning callers each put a gift on hold and broadcast nothing,
  while an ordinary order on both rails is still published. Held: two reconcile passes
  change not one column; `fulfillRequest`, the admin's Fulfil and Refund, `refund.js`
  itself, cancel and the Lightning refund form all refuse; the stranded report and the
  alerts leave it out and report an underpaid gift; the wall refuses a gift forced public
  by hand; hooks retired, an abandoned order's address cleared, a held one's kept. Codes:
  no code, link or secret anywhere in a dump of every table. Switches: off stops new gifts
  and a gift paid afterwards is still held.
  **Claiming and taking back (G–J).** On-chain claims to all five address types, read back
  from the signed transaction: one input, the message, the gift to the sat, the giver's fee
  rate, the card price left with the service; a Lightning-paid gift of 300,000 sats claimed
  out of the treasury. Lightning claims to an address and to an invoice; eleven destinations
  refused before the gift is locked; a node one sat short offers on-chain only. Every
  obstacle (locked, expired, post-dated, card unpaid, payout on record) refused twice —
  through the route, and through the statement itself by handing a claim a stale read.
  Failures: a refused transaction is never refunded to the payer, by any of five callers;
  a dropped connection, "already paid", a timed-out broadcast, a vanished payment and an
  abandoned lock all end with a human, and none of them back on hold. The operator's three
  endpoints in both directions, with "paid" and "not paid" sent at the same moment. Returns
  on both rails: exactly the gift, no `OP_RETURN`, the right change address. Races: five
  simultaneous attempts on one gift, six times over, and take-back against claim against
  lock, six times over — the payment is spent once. One gift in each in-between state
  against all twelve things that could move it. A ledger at the end: every gift that left,
  left exactly one way. And the shape of `gift_claims.js` itself: which statements take a
  gift off hold, which put one back, and that the abandoned-lock pass never does.
  **The card by credit card (K).** The order asks for gift + reserve and no EUR price; the
  gift is held but not claimable until the card is paid. What is sent to Stripe, field by
  field, and that nothing about the giver is. One session for three simultaneous clicks; an
  old one expired before a new one; none made blind. Seven webhooks that are not Stripe's
  refused before any lookup; a correctly signed event that *says* paid, not believed; nine
  sessions Stripe reports as something other than this card's price, paid, refused by the
  webhook and by the page's own check; a failed lookup answered 503 and then retried;
  replays; the other product's events untouched; an id that is a path never reaching the
  Stripe call. The webhook that never arrives, found by the giver's page, the recipient's
  page, and the claim itself. Card first and bitcoin second. A card paid twice. The switches,
  the alert, and that neither secret is in the database or in a log statement.
  **The card and the pages (L).** The print view: who gets the code and when (never the
  giver of a posted card, never before both parts are paid, never after the gift is gone),
  the link's exact form, the QR code. The operator's list (no code in it), print view and
  "posted", the reminder, and the 60-day clearing of addresses. The four pages mounted on a
  real server: served when on, 404 when off, their files unreachable by eight spellings of
  the path, the headers; and read as text: no `innerHTML`, nothing loaded from elsewhere,
  codes only in fragments, the shop asking the server for its price. The price sources:
  one down, one hanging, two left, one alone, two that disagree, one wildly wrong.
  **190 bugs reintroduced, 190 caught** (2026-11-20, `tools/christmas_mutations.py`, about
  an hour on the Pi). **The pages were also run once in a real browser** against a
  throwaway instance (`tools/christmas_demo.sh`) — order, payment page, lock, print, redeem
  — which is how the unreachable price source was found. The suite cannot do that. Two runs taught something. The first, in phase 1, missed a gift
  row born with the legacy `isPublic` default because a later statement repaired it, so
  `queue.js` is now also tested on its own. The second missed three, and one was a real
  gap: the operator's "paid" and "not paid" arriving together could leave a gift on hold
  *and* marked paid — claimable by nobody, though never paid twice. Each statement now
  checks the other's work, and both orders are tested. Rerun it if you touch `gifts.js`,
  `gift_claims.js`, `stripe_card.js`, `gift_pricing.js`, `routes/christmas.js`, any of the three payment
  statements, or the gift guards in `refund.js`, `request_service.js`, `reconcile.js`,
  `lightning.js` and `routes/admin.js`.
- `wallet_view.js` — 16. What the wallet view asks the explorers: change only at the indices
  paid on-chain orders can have used, the treasury at `/2/0` only, receive still past the
  highest index ever issued; and that the app reaches every server a host resolves to.
- `treasury.js` — 176. The treasury spending path: the estimate against real signed
  transactions at every payload size and input count, the fee floor and the post-signing
  relay check, the guards that refuse before anything is signed, dust and change and where
  the money goes, broadcast classification through the provider chain, the UTXO ledger and
  the spend lock under genuinely concurrent calls, the second selection pass that dust
  cannot wall off, the quarantine that withdraws only its own optimism, the retry that
  re-sends signed bytes rather than building a second transaction, the ceiling measured on
  every term, absorbed dust change, and that an image reaches the chain as bytes rather than
  as base64. The chain layer is stubbed on the module object before `treasury.js` is
  required, and the broadcast stub models a mempool — it drops spent outpoints and reports
  our own change back — because a frozen UTXO list left the depth carry-over as dead code.
- `site_delivery.js` — 165. How the site is served and what it says about itself: the HTTPS
  redirect and the three things it must never do, HSTS only over TLS, the admin `noindex`, the
  cache rule for versioned versus unversioned URLs, the head tags, the real dimensions of the
  shipped `og.png`, that the JSON-LD parses and states only a price the service can hold, the
  wall's ETag gating, the reserved image height, and the admin password throttle — the lockout,
  that it is per address, that a correct password clears it, that the unconfigured-server branch
  never counts, and that one lockout is one Telegram message — and that the admin answers only
  from the home network: a 404 for anything through Cloudflare or from a public peer, from the
  tunnel's own private address too, the gate mounted on every path ahead of every static mount and
  API router, encoded and dot-segment paths recognised as admin, the real `express.static` refusing
  them through the tunnel (section 13 — a mutation back to the raw prefix fails 7 checks), and
  `X-Forwarded-For` never taken as the client. Reads the shipped files off disk.

`wall.js` lifts the candidate SQL **out of `reconcile.js` and executes it**, rather than
restating it. A restated copy keeps passing after somebody deletes the guard from the real
module, which is the one failure that section exists to catch.

Throwaway databases are built from `schema.js`, so a test schema can no longer drift from
production — that drift already broke a harness once, when `archivedAt` was added.

They all point at `/home/admin/webseiten/op_returner/backend/src` by absolute path, so they
test the deployed tree directly. They previously lived in a session scratchpad under
`/tmp`, one reboot away from being lost.

An end-to-end suite also exists (20 API tests against a real server on a throwaway
database). Rehearse any schema change against a *copy* of the production database before
deploying.

**Prove a guard actually fires before trusting it.** Copy `backend/src` to a temp dir,
symlink `node_modules` next to it, reintroduce the bug there, point a copy of the harness
at it by editing its `SRC` constant, and check the assertions fail. Reintroducing the
flat 31-vByte recipient output this way reproduces the 2026-08-06 production error
verbatim — `computed fee 458 sats is below the 476 sat minimum for a 238 vByte
transaction`. Never do this against `backend/src` itself.

Three more that have been checked this way. Dropping `WALL_WHERE_SQL` from `WALL_PAYLOAD_SQL`
— leaving the payload endpoint with only `status = 'op_return_broadcasted'` — makes
`wall_image_render.js` fail 13 assertions and print `"LEAK"` for the operator-hidden row.
The other two are worth re-checking if you touch webhooks:
dropping the address fallback in `judgeHook` turns a hook belonging to a live
`pending_payment` row into `"reason":"no request claims this hook","orphaned":true` — a
prune would delete the webhook watching a customer mid-payment. Removing the
`webhooksRetiredAt` rollback leaves `the next pass retries it — []`: nothing retries, and
the row claims a teardown that never happened.

Four more, all checked this way against `operator_view.js`. Dropping the text fallback from
`notifier.js` `fire` means a Telegram photo rejection produces **no notification at all**.
Restoring the awaited lookup at the top of `showDetails` makes the modal stop painting before
the block explorer answers. Changing the frontend quote to `Math.ceil(vb * rate)` puts the
surcharge shown 4 sats away from the one charged. Adding `image/svg+xml` to the admin panel's
`IMAGE_KINDS` breaks three assertions at once, including the one binding it to the wall's list.

The treasury hardening was checked this way as a matter of course rather than as a
spot-check: **eighteen bugs reintroduced, eighteen caught.** Worth knowing if you touch that
file — removing the second selection pass, quarantining a whole attempt on
`inputs_already_spent`, rebuilding instead of re-broadcasting a signed transaction, sorting
equal-value candidates unstably, taking the chain's word for an ancestor count, reporting
the priced fee instead of the real one, a fee-blind ceiling, and embedding base64 all fail
`treasury.js` loudly. Two of those were found by review *after* the tests were written and
were passing: a guard is only as good as the mutation nobody thought to try.

`refund.js` exports `estimateRefundVBytes`, which the harness asserts against. It takes a
second argument (the refund output's size) and uses a 10.5-vByte overhead rather than 10,
so a single-input P2WPKH sweep is 110 vBytes, not 109. The old numbers priced the four
refunds of 2026-08-06 at 1.96 sat/vB against a floor that is meant to be 2.

Two useful patterns when changing anything that builds a transaction:

- Build and sign the real PSBT with a throwaway key and compare `virtualSize()` against
  the estimate. The estimate must never come out below the real size.
- Stub `axios.post` before requiring `chain_providers.js` to exercise the fallback order
  without touching the network. The broadcast order is blockcypher, mempool.space,
  blockstream.info.

For manual checks, never point a test server at production data. The live database lives
in the `op-returner_op_returner_data` Docker volume.

## Deploying

`backend/` and `frontend/` are bind-mounted into the container, so a code change needs a
`docker restart op_returner` — `docker compose up -d` alone will not reload JS. Only
compose-file or env changes need `up -d`. **Editing a file under `backend/src/` changes
nothing until that restart**, so a "fixed" money path is still broken until you do it.

**A deploy check must not be `curl … | grep -q` — found 2026-11-20.** `grep -q` exits on its
first match, `curl` then fails writing the rest of a large page (exit 23), and under
`set -o pipefail` the pipeline counts as failed. The upvotes deploy rolled itself back for
exactly this: every suite passed, the homepage had its vote buttons, and the check said it
did not. `/api/wall` passed the same shape of check only because it is small. Read the page
into a string first: `grep -q … <<<"$(curl -s …)"`.

**phoenixd** is its own compose service, built from `deploy/phoenixd/Dockerfile` — the
official **JVM** release on OpenJDK 21, pinned by SHA-256 to ACINQ's signed checksums. Not
the native arm64 binary: on this Pi 4 it dies with SIGILL (exit 132) seconds after start,
because the Cortex-A72 lacks the ARMv8 crypto and atomics extensions it assumes (found on
the first real start, 2026-10-02). The JVM build runs in about 150 MB. Its data (seed,
channels, `phoenix.conf`) is the external volume `op-returner_phoenixd_data`. To upgrade:
verify the new `SHA256SUMS.asc` with gpg against key `E434ED292E85643A`, change both `ARG`s,
then `docker compose build phoenixd && docker compose up -d phoenixd`. Restarting it is safe
when no payment is in flight; the webapp copes with it being down (Lightning is simply not
offered).

Schema migrations are additive `ALTER TABLE ADD COLUMN` statements in `database.js`,
applied on boot. The HTTP listener and the scheduled jobs both start only after
`initializeDatabase` signals ready — do not move `app.listen` back out of that callback,
or early requests will hit a database with no `wallet_state` row.

## Secrets

`.env` holds the wallet mnemonic, admin password, BlockCypher token, Telegram bot token,
Cloudflare tunnel token, and phoenixd's API password and webhook secret (`PHOENIXD_*`, the
same values as in `phoenix.conf` inside the phoenixd volume).

For Christmas it also holds `STRIPE_SECRET_KEY` — a **live** key, the Bubby account's, copied
on 2026-11-20. `docker-compose.yml` passes it to the container from the next `up -d`, where
`stripe_card.js` sends it to `api.stripe.com` and nowhere else; it does nothing until
`STRIPE_WEBHOOK_SECRET` (this service's own endpoint's signing secret, not Bubby's) is
there too. Neither is ever logged. And, once the product is switched on, `GIFT_CODE_SECRET`. That one derives every card's claim code: it
must be **backed up like the mnemonic and never changed**, because a card already posted
only works under the secret it was printed with.

**The phoenixd seed is a second wallet.** It lives only in `seed.dat` in the phoenixd
volume, and it is not derived from the main mnemonic: the operator must back up its 12
words separately, or a lost volume loses the Lightning balance. Never print it. It is gitignored (as is `.env.*`, so backups cannot be
committed either). `docker-compose.yml` passes them by reference. Never print these
values, and never copy `.env` to a path that is not ignored.
