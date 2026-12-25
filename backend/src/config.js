// backend/src/config.js
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const bitcoin = require('bitcoinjs-lib');

const {
    PORT, MNEMONIC, BLOCKCYPHER_TOKEN, WEBHOOK_RECEIVER_BASE_URL, ADMIN_PASSWORD, API_KEY, SUPPORT_EMAIL,
    TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
} = process.env;

// Basic validation
if (!MNEMONIC || MNEMONIC.split(' ').length < 12) {
    console.error("FATAL ERROR: MNEMONIC environment variable not found or is invalid.");
    process.exit(1);
}
if (!BLOCKCYPHER_TOKEN) {
    console.warn("WARNING: BLOCKCYPHER_TOKEN environment variable not found. Webhook registration will be skipped.");
}
if (!WEBHOOK_RECEIVER_BASE_URL) {
    console.error("FATAL ERROR: WEBHOOK_RECEIVER_BASE_URL environment variable not found.");
    process.exit(1);
}
if (!API_KEY) {
    console.warn("WARNING: API_KEY environment variable not set. API endpoints will reject all requests.");
}

// Taproot support.
//
// bitcoinjs routes a bech32m v1 address through payments.p2tr(), which refuses to decode
// one until an ECC backend is registered. Without this, `toOutputScript` THROWS on a
// perfectly valid `bc1p…` address, and intake reports it as "not a valid Bitcoin address
// for this network" — so a customer paying to Taproot was turned away, and a Taproot payer
// could not be auto-refunded either. It failed closed, so no money was ever at risk, but
// it turned away legitimate business.
//
// Registered here because every module on a money path requires config, so there is no
// import order in which a Taproot address can reach toOutputScript before the backend
// exists. wallet_scan.js keeps its own lazy call; initEccLib is idempotent.
bitcoin.initEccLib(require('tiny-secp256k1'));

// Try every address a host resolves to, not just the first.
//
// Node <20 connects ONLY to the first address a name resolves to. mempool.space resolves
// to seven servers, and from this network one of them (103.165.192.204) never accepts a
// TCP connection — and it is the one the router lists first. So every request to
// mempool.space hung for the full 8-second timeout: 4 of 4 when measured on 2026-10-03.
// CLAUDE.md had recorded it as "times out most of the time" without the cause.
//
// autoSelectFamily is Node's happy-eyeballs: it tries the resolved addresses in turn,
// moving on after AUTO_SELECT_ATTEMPT_MS without a connection. It is the default from
// Node 20; this container runs 18. Set here because every module on a network path
// requires config, so no request can be made before it is on.
const net = require('net');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(true);
    // Generous for a TCP handshake (mempool.space answers in ~25 ms, Blockstream in ~200),
    // short enough that one dead server costs half a second, not a whole request.
    if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
        net.setDefaultAutoSelectFamilyAttemptTimeout(500);
    }
}

const NETWORK = bitcoin.networks.bitcoin; // Or bitcoin.networks.testnet
const NETWORK_NAME = NETWORK === bitcoin.networks.bitcoin ? 'main' : 'test3';

// Fee and transaction constants
const SERVICE_FEE_SATS = 3000;
const DUST_LIMIT_SATS = 546;
const DEFAULT_FEE_RATE = 2; // sats per vByte

// Intake validation bounds.
// amountToSend must be either 0 (no recipient output) or at least DUST_LIMIT_SATS.
// Anything in between produces a non-standard "dust" output that relays reject —
// which previously happened *after* the customer had already paid.
// A transaction paying exactly 1 sat/vByte sits precisely on Bitcoin's minimum relay
// fee, and providers reject it as "non standard: low fee rate" — observed in production
// on 2026-08-01. Anything we build must clear that floor with room to spare, so the
// effective rate is never allowed below MIN_EFFECTIVE_FEE_RATE regardless of what the
// customer asked for. The difference comes out of the service fee, not the customer.
const MIN_FEE_RATE = 2;   // sats/vByte, lowest a customer may request
const MAX_FEE_RATE = 500; // sats/vByte
const MIN_EFFECTIVE_FEE_RATE = 2; // sats/vByte, hard floor applied when building
const MAX_AMOUNT_TO_SEND_SATS = 100_000_000; // 1 BTC sanity ceiling

// The most a single treasury transaction may take out of the treasury — fee plus
// recipient payout, change excluded.
//
// The treasury is the one address in this service that is a hot wallet: it holds the
// operator's own float, the key that spends it lives in the same process, and it is about
// to fund publications that customers pay for on a rail with no chargeback. Every other
// money path spends a UTXO a customer just funded, so its worst case is bounded by what
// that customer sent. This one is bounded by nothing at all unless it is bounded here.
//
// 250,000 sats is comfortably above the most expensive publication the service can
// legitimately produce — a 20,000-byte image is about 20,110 vBytes, so 201,100 sats even
// at 10 sat/vB — and far below a treasury balance worth defending. A text proof costs
// about 500. Raise it with TREASURY_MAX_SPEND_SATS if a genuinely larger payout is ever
// wanted; a transaction over the ceiling is refused as permanent, not retried.
const TREASURY_MAX_SPEND_SATS = Number(process.env.TREASURY_MAX_SPEND_SATS) > 0
    ? Number(process.env.TREASURY_MAX_SPEND_SATS)
    : 250_000;

// Request retention.
//
// Requests are archived, never deleted: a row is the only record of what a customer
// asked for and where their money would go, and losing it destroys the ability to
// attribute a late payment to an address. `archivedAt` marks a row dead; `status` is
// deliberately left alone, because it is the behavioural signal worth keeping.
//
// The two deadlines are separate on purpose. Webhooks are retired first, because holding
// two BlockCypher hooks open per abandoned order costs a quota the money paths need.
// Archiving happens later, and only after one final chain check: an address that turns
// out to hold money is NOT archived — it is recorded and reported, for a human to decide.
// Between the two deadlines nothing is watching the address automatically, but the
// customer's own status polling still does its own chain check, and the archive-time
// check is the backstop.
const WEBHOOK_RETIRE_AFTER_MS = 62 * 60 * 60 * 1000;   // 62 hours
const REQUEST_ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Long-horizon redaction of archived orders that were never paid.
//
// The ROW is never removed — it carries the index-to-address mapping that keeps a late
// payment attributable, and the UNIQUE constraints that stop an index being re-issued.
// Only the content is dropped: the customer's message, anything they wrote to us, and
// the address they wanted paid. Everything a behavioural question needs survives —
// when it was made, what fee rate, what amount, how big the message was, how it died.
//
// Six months, because the point is to not hold a stranger's words forever, not to save
// space: 67 orders in nine months is nothing. A redaction is irreversible, so it is
// guarded exactly like an archive, including a fresh chain check — money can arrive at
// an address long after it was abandoned, and the message is the only record of what
// that money was for.
const REDACT_ARCHIVED_AFTER_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
const REDACTION_ENABLED = process.env.REDACTION_ENABLED !== 'false'; // opt-out, on by default

// The orphaned-webhook sweep, run as part of the same retention job.
//
// Every other retention pass reasons from our own tables. This one cannot: `deleteWebhook`
// has never been able to report success, so a hook that failed to delete leaves a row
// saying "retired" and a webhook that is still live and still billing. Only BlockCypher
// knows which is true, so the sweep asks it. Opt-out because it deletes things.
const WEBHOOK_SWEEP_ENABLED = process.env.WEBHOOK_SWEEP_ENABLED !== 'false';

// Failure handling
const MAX_FULFILL_ATTEMPTS = 3;
const RECONCILE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

// How often to ask whether published OP_RETURN transactions have reached a block.
// Purely a view/reporting concern (confirm_watch.js), and Esplora-only, so it spends none
// of the BlockCypher allowance. Five minutes is well under a block interval and the pass
// is capped, so it stays cheap on a table that grows forever.
const CONFIRM_WATCH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// How long an OP_RETURN may sit unconfirmed before the operator is told. At the 2 sat/vB
// floor a slow confirmation is normal, so this is deliberately past "just slow" — it is
// the threshold for "this probably fell out of the mempool and nobody would ever know".
const OP_RETURN_UNCONFIRMED_ALERT_MS = 24 * 60 * 60 * 1000; // 24 hours
const REFUND_ENABLED = process.env.REFUND_ENABLED !== 'false'; // opt-out, on by default

// Customer feedback on failed requests
const USER_FEEDBACK_MAX_BYTES = 1000;

// Intake throttling.
//
// Creating a request is not free: it burns a wallet index permanently (queue.js), writes
// a row, and registers two BlockCypher webhooks against a free-tier allowance the money
// paths depend on. The endpoint is public — `optionalApiKey` lets a caller through when
// no key is presented — and until now the 48-hour cleanup delete was the only thing
// bounding that table at all. Requests are archived rather than deleted now, so the only
// bound left is here.
//
// Sized against real behaviour rather than guessed: the heaviest genuine user so far made
// four orders in ninety minutes (2026-08-06), and a customer repricing a fee rate makes
// two within a minute. Ten an hour leaves generous headroom for both; the daily cap stops
// a slow drip from adding up. A caller presenting a valid API key is exempt.
const INTAKE_MAX_PER_HOUR = 10;
const INTAKE_MAX_PER_DAY = 40;

// Wallet view (read-only; nothing here can spend).
// A branch is scanned until this many consecutive never-used addresses are seen. 20 is
// the BIP44 convention and what Electrum and Sparrow use, so a scan here finds the same
// addresses they would.
const WALLET_GAP_LIMIT = 20;
// Hard ceiling per branch, so a pathological path cannot issue unbounded API calls.
const WALLET_MAX_SCAN_INDICES = 200;
// Balances are cached this long. Generous on purpose: a full scan touches well over a
// hundred addresses, so a short window meant the panel re-scanned on nearly every visit
// and spent 30s doing it. The panel shows when the figures were last checked and has a
// Refresh button that forces a fresh read, which is how a wallet app normally behaves.
const WALLET_CACHE_TTL_MS = 10 * 60 * 1000;
// Parallel address lookups. Kept deliberately low: blockstream.info starts returning 429
// at 8 parallel requests, and the same hosts serve the money paths, so tripping their
// limits here would hurt broadcasts too.
const WALLET_SCAN_CONCURRENCY = 4;
// Hard wall-clock budget for one whole scan. This runs inside an admin HTTP request, and
// when both Esplora hosts are struggling at once — one rate-limiting, the other timing
// out at the connection — a full scan can otherwise spend minutes failing. Past the
// budget the scan stops, falls back to the last known figures, and says it is incomplete.
const WALLET_SCAN_BUDGET_MS = 35 * 1000;
// An explicit Refresh (and the 6-hour warm scan) gets longer. A full re-read across
// growing receive + change branches can take 50-75s when one Esplora host is timing out,
// so 60s was cutting scans short and leaving the panel permanently incomplete. The
// page-load path stays quick because settled/archived zero-balance receive addresses
// reuse the warm cache for 24h while treasury, change and active orders stay live.
const WALLET_REFRESH_BUDGET_MS = 120 * 1000;
// How often the service re-reads the wallet on its own, so the panel is served from a
// warm cache instead of making whoever opens it wait out a scan. The caches expire after
// WALLET_CACHE_TTL_MS, which is ten minutes, so without this the first visit of the day
// always paid for ~160 Esplora lookups — about 29 s — and so did the first visit after
// every restart, because the overview cache lives in memory.
//
// Four times a day is cheap for mempool.space and deliberately far below anything a rate
// limit would notice. It must stay on the Esplora path: balance lookups never go to
// BlockCypher, whose per-address billing once spent the allowance the webhooks need.
const WALLET_WARM_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Not at boot. Startup already runs reconciliation, which talks to providers, and a
// deploy should not fire a second burst at them while the service is still coming up.
const WALLET_WARM_DELAY_MS = 2 * 60 * 1000;

// Telegram notifications. Silently inactive unless both the token and chat id are set,
// so the service behaves exactly as before when they are absent.
const NOTIFY_ENABLED = process.env.NOTIFY_ENABLED !== 'false';
if (NOTIFY_ENABLED && (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID)) {
    console.warn('WARNING: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set. Activity notifications are disabled.');
}

// The origin this site is served from, with no trailing slash — used to build the
// absolute URLs that a canonical tag and a sitemap must carry.
//
// Derived from WEBHOOK_RECEIVER_BASE_URL rather than hardcoded: that value is already
// required at boot, already points at this deployment, and two independent notions of
// "where this site lives" is how a sitemap ends up advertising the wrong host. Trailing
// slashes are stripped because every caller appends a path beginning with one.
const PUBLIC_BASE_URL = String(WEBHOOK_RECEIVER_BASE_URL || '').replace(/\/+$/, '');

// Lightning, through a phoenixd node on the same Docker network. See lightning.js.
//
// Off unless all three are set, so a deployment without phoenixd behaves exactly as it
// did before: intake refuses `paymentMethod: 'lightning'` and the page never offers it.
const PHOENIXD_URL = String(process.env.PHOENIXD_URL || '').replace(/\/+$/, '');
const PHOENIXD_PASSWORD = process.env.PHOENIXD_PASSWORD || '';
const PHOENIXD_WEBHOOK_SECRET = process.env.PHOENIXD_WEBHOOK_SECRET || '';
// Two switches, deliberately different:
//   LIGHTNING_CONFIGURED  phoenixd is set up. Gates everything that RECEIVES or RETURNS
//                         money — the webhook, invoice polling, refunds — because an
//                         invoice already issued can still be paid.
//   LIGHTNING_ENABLED     configured AND not switched off. Gates only what takes NEW
//                         orders: offering Lightning on the page, and intake.
// LIGHTNING_ENABLED=false is the kill switch, and it must never strand a payment.
const LIGHTNING_CONFIGURED = !!(PHOENIXD_URL && PHOENIXD_PASSWORD && PHOENIXD_WEBHOOK_SECRET);
const LIGHTNING_ENABLED = process.env.LIGHTNING_ENABLED !== 'false' && LIGHTNING_CONFIGURED;
if (process.env.LIGHTNING_ENABLED !== 'false' && !LIGHTNING_ENABLED && (PHOENIXD_URL || PHOENIXD_PASSWORD)) {
    console.warn('WARNING: Lightning is half-configured (PHOENIXD_URL, PHOENIXD_PASSWORD and PHOENIXD_WEBHOOK_SECRET are all needed). Lightning is off.');
}

// How long a Lightning invoice stays payable. Long enough to find a wallet and scan a
// code; short because every open invoice holds a slice of the treasury in reserve (see
// lightning.js treasuryCapacity), and an abandoned one keeps holding it until it expires.
const LN_INVOICE_EXPIRY_SECONDS = 30 * 60;

// Kept free in the treasury on top of every open Lightning order. The quote prices one
// input; a fragmented treasury may need several at 68 vBytes each, and the service pays
// for those, not the customer.
const LN_TREASURY_MARGIN_SATS = 2000;

// SatWire Christmas — bitcoin gift cards. See CHRISTMAS_PLAN.md, gifts.js, gift_pricing.js.
//
// Two switches, the same shape as Lightning's and for the same reason:
//   CHRISTMAS_CONFIGURED  the code secret is set. Gates everything that concerns a gift
//                         ALREADY SOLD — its order page, and later its claim and pull-back.
//   CHRISTMAS_ENABLED     configured AND switched on. Gates only what sells NEW gifts.
// Neither one decides whether a paid gift is held: that keys on the row's own `giftId`,
// so switching the product off can never turn a held gift into an ordinary order that
// reconcile publishes.
//
// GIFT_CODE_SECRET derives each card's claim code and each giver's order link (gifts.js).
// The codes are never stored, only their hashes, so this secret is what lets a card be
// printed again — and what must never be printed, logged or changed once a gift exists.
const GIFT_CODE_SECRET = process.env.GIFT_CODE_SECRET || '';
const CHRISTMAS_CONFIGURED = GIFT_CODE_SECRET.length >= 32;
const CHRISTMAS_ENABLED = process.env.CHRISTMAS_ENABLED === 'true' && CHRISTMAS_CONFIGURED;
if (process.env.CHRISTMAS_ENABLED === 'true' && !CHRISTMAS_CONFIGURED) {
    console.warn('WARNING: CHRISTMAS_ENABLED is set but GIFT_CODE_SECRET is missing or shorter than 32 characters. Christmas is off.');
}

// The operator's decisions (2026-11-20). The minimum is the draft page's and was not
// explicitly confirmed; the maximum was.
const GIFT_MIN_SATS = 25_000;
const GIFT_MAX_SATS = 1_000_000;
// Counted in characters, as the page counts them. The price comes from the on-chain BYTES.
const GIFT_MESSAGE_MAX_CHARS = 280;
// The giver picks how long the code works, counted from the day it becomes redeemable.
// Nothing may be held for more than a year from purchase.
const GIFT_EXPIRY_MONTHS = [1, 3, 6, 12];
const GIFT_MAX_HOLD_MS = 366 * 24 * 60 * 60 * 1000;

// What the CARD costs, in euro cents. A: SatWire prints and posts it. B: the giver prints
// it at home. The gift itself is never sold: it is always the giver's own bitcoin.
const GIFT_CARD_EUR_CENTS = { A: 1500, B: 500 };
// Flat postage for option A. PROVISIONAL, as is the list of countries it covers.
const GIFT_SHIPPING_EUR_CENTS = 250;
const GIFT_SHIP_COUNTRIES = [
    'AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR',
    'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE',
    'SI', 'SK',
];
// Placeholder motifs until the painter's artwork exists; the ids the draft page uses.
const GIFT_MOTIFS = ['1', '2', '3'];

// What phoenixd charges to send a Lightning payment: 0.4 % + 4 sat (ACINQ's published
// fee). A gift claimed over Lightning is paid by phoenixd, and that fee comes out of the
// giver's reserve — never out of the gift.
const GIFT_LN_FEE_PPM = 4000;
const GIFT_LN_FEE_BASE_SATS = 4;

// The treasury ceiling for a GIFT transaction only. A Lightning-paid gift claimed on-chain
// is paid out of the treasury, gift included, so it cannot fit under the 250,000-sat
// ceiling every other treasury spend keeps. Kept separate rather than raising that one:
// an ordinary order has no business taking a million sats out of the hot wallet.
const GIFT_TREASURY_MAX_SPEND_SATS = GIFT_MAX_SATS + TREASURY_MAX_SPEND_SATS;

// How old the EUR price may be when a card priced in euros is quoted in sats.
const EUR_RATE_MAX_AGE_MS = 10 * 60 * 1000;

// The card by credit card (stripe_card.js). Stripe sells the CARD, for euros — never
// bitcoin. The key belongs to an account shared with another product; this service has
// its own webhook endpoint (POST /api/webhook/stripe) and its own signing secret. Both
// must be present, or paying by credit card is not offered at all. Neither is ever logged.
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const CARD_CHECKOUT_CONFIGURED = /^sk_(live|test)_.{10,}/.test(STRIPE_SECRET_KEY) && STRIPE_WEBHOOK_SECRET.length >= 16;
// Not an environment variable: the secret key is sent to this host and to no other.
const STRIPE_API_BASE = 'https://api.stripe.com';
// How long a Checkout page stays payable. Stripe allows 30 minutes to 24 hours.
const GIFT_CARD_CHECKOUT_MINUTES = 120;

module.exports = {
    PORT: PORT || 3000,
    PUBLIC_BASE_URL,
    ADMIN_PASSWORD,
    API_KEY,
    MNEMONIC,
    BLOCKCYPHER_TOKEN,
    WEBHOOK_RECEIVER_BASE_URL,
    SUPPORT_EMAIL,
    NETWORK,
    NETWORK_NAME,
    BLOCKCYPHER_API_BASE: `https://api.blockcypher.com/v1/btc/${NETWORK_NAME}`,
    // Fee and transaction constants
    SERVICE_FEE_SATS,
    DUST_LIMIT_SATS,
    DEFAULT_FEE_RATE,
    // Intake validation bounds
    MIN_FEE_RATE,
    MAX_FEE_RATE,
    MIN_EFFECTIVE_FEE_RATE,
    MAX_AMOUNT_TO_SEND_SATS,
    TREASURY_MAX_SPEND_SATS,
    // Request retention
    WEBHOOK_RETIRE_AFTER_MS,
    REQUEST_ARCHIVE_AFTER_MS,
    REDACT_ARCHIVED_AFTER_MS,
    REDACTION_ENABLED,
    WEBHOOK_SWEEP_ENABLED,
    // Failure handling
    MAX_FULFILL_ATTEMPTS,
    RECONCILE_INTERVAL_MS,
    CONFIRM_WATCH_INTERVAL_MS,
    OP_RETURN_UNCONFIRMED_ALERT_MS,
    REFUND_ENABLED,
    // Customer feedback
    USER_FEEDBACK_MAX_BYTES,
    // Intake throttling
    INTAKE_MAX_PER_HOUR,
    INTAKE_MAX_PER_DAY,
    // Wallet view
    WALLET_GAP_LIMIT,
    WALLET_MAX_SCAN_INDICES,
    WALLET_CACHE_TTL_MS,
    WALLET_SCAN_CONCURRENCY,
    WALLET_SCAN_BUDGET_MS,
    WALLET_REFRESH_BUDGET_MS,
    WALLET_WARM_INTERVAL_MS,
    WALLET_WARM_DELAY_MS,
    // Telegram notifications
    TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID,
    NOTIFY_ENABLED,
    // Lightning
    PHOENIXD_URL,
    PHOENIXD_PASSWORD,
    PHOENIXD_WEBHOOK_SECRET,
    LIGHTNING_CONFIGURED,
    LIGHTNING_ENABLED,
    LN_INVOICE_EXPIRY_SECONDS,
    LN_TREASURY_MARGIN_SATS,
    // Christmas gift cards
    GIFT_CODE_SECRET,
    CHRISTMAS_CONFIGURED,
    CHRISTMAS_ENABLED,
    GIFT_MIN_SATS,
    GIFT_MAX_SATS,
    GIFT_MESSAGE_MAX_CHARS,
    GIFT_EXPIRY_MONTHS,
    GIFT_MAX_HOLD_MS,
    GIFT_CARD_EUR_CENTS,
    GIFT_SHIPPING_EUR_CENTS,
    GIFT_SHIP_COUNTRIES,
    GIFT_MOTIFS,
    GIFT_LN_FEE_PPM,
    GIFT_LN_FEE_BASE_SATS,
    GIFT_TREASURY_MAX_SPEND_SATS,
    EUR_RATE_MAX_AGE_MS,
    STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET,
    CARD_CHECKOUT_CONFIGURED,
    STRIPE_API_BASE,
    GIFT_CARD_CHECKOUT_MINUTES,
};
