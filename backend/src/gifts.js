// backend/src/gifts.js
//
// SatWire Christmas: a bitcoin gift on a painted card. See CHRISTMAS_PLAN.md for every
// decision behind it; this file is what is built so far — a gift can be ORDERED, PAID and
// HELD. Claiming it and taking it back are not built yet, and until they are, nothing in
// this service moves a held gift's money anywhere.
//
// WHAT A GIFT IS, IN THE DATABASE
//
//   A `requests` row like any other order, with two differences:
//
//     giftId        points at its `gifts` row. Written by the INSERT that creates the row.
//     amountToSend  the gift, in sats — with NO targetAddress yet. Nobody knows where it is
//                   going until the recipient says so; both builders pay a recipient only
//                   when there is an address, so until then this is a record, not a payout.
//
//   When its payment is recorded the row goes to 'gift_held' instead of
//   'payment_confirmed'. That is the whole mechanism: reconcile.js selects what it
//   publishes and refunds by explicit status, and 'gift_held' is on none of its lists.
//
// RULES THIS FILE KEEPS
//
//   - Nothing is quoted before every parameter that decides the price or the payout is
//     validated (validateOrder), exactly as routes/api.js does for an ordinary order.
//   - A claim code and an order link are never stored. They are derived from the gift id
//     under GIFT_CODE_SECRET, and only their SHA-256 is in the table.
//   - Recording that a gift is held never throws into, or waits on, a payment path.
//   - This module must not require lightning.js — lightning.js requires it.

const crypto = require('crypto');
const appConfig = require('./config');
const payload = require('./payload');
const events = require('./request_events');
const notifier = require('./notifier');
const { dbGet, dbRun } = require('./db_utils');

/** The status of a paid gift nobody has claimed yet. On none of reconcile.js's lists. */
const HELD = 'gift_held';

/**
 * The other statuses only a gift can have (gift_claims.js). Like HELD, none of them is on
 * any list reconcile.js publishes or refunds from.
 *
 *   gift_paying           a Lightning payout to the recipient is in flight. THE CLAIM LOCK.
 *   gift_payout_unknown   phoenixd could not say whether that payout went through. A human
 *                         settles it; nothing retries it, because a retry could pay twice.
 *   gift_returning        the gift is going back to its giver. THE PULL-BACK LOCK.
 *   gift_return_unknown   the same doubt, about a return.
 *
 * A claim that pays on-chain needs none of these: it gives the row its recipient and moves
 * it straight to 'payment_confirmed', where the ordinary machinery publishes it. A
 * finished return is 'refunded', with refundTxId set, like any refund.
 */
const PAYING = 'gift_paying';
const PAYOUT_UNKNOWN = 'gift_payout_unknown';
const RETURNING = 'gift_returning';
const RETURN_UNKNOWN = 'gift_return_unknown';

/** True for every status that exists only for gifts. Used where an operator's button must refuse. */
function isGiftOnlyStatus(status) {
    return typeof status === 'string' && status.startsWith('gift_');
}

/**
 * The status a row takes when its payment is confirmed, decided by the row itself.
 *
 * ONE string, used by every statement that records a payment (routes/webhook.js, the
 * status poll's self-heal in routes/api.js, lightning.js recordPayment). There are three
 * of them, and a gift that reached 'payment_confirmed' through the one somebody forgot
 * would be published by the next reconcile pass with its money still unclaimed.
 */
const PAID_STATUS_SQL = `CASE WHEN giftId IS NOT NULL THEN '${HELD}' ELSE 'payment_confirmed' END`;

function isGiftRow(row) {
    return !!row && !!row.giftId;
}

// --- Codes ------------------------------------------------------------------------

const CODE_BYTES = 16; // 128 bits: not guessable, and short enough for a small QR code

function derive(kind, giftId, config = appConfig) {
    if (!config.CHRISTMAS_CONFIGURED) throw new Error('GIFT_CODE_SECRET is not configured');
    return crypto.createHmac('sha256', config.GIFT_CODE_SECRET)
        .update(`${kind}:${giftId}`)
        .digest()
        .subarray(0, CODE_BYTES)
        .toString('base64url');
}

/** The code under the scratch-off field. Whoever holds it can claim the gift. */
function claimCode(giftId, config = appConfig) {
    return derive('claim', giftId, config);
}

/** The giver's order link. Whoever holds it can see the order, and later take the gift back. */
function orderToken(giftId, config = appConfig) {
    return derive('order', giftId, config);
}

function hashCode(code) {
    return crypto.createHash('sha256').update(String(code)).digest('hex');
}

const CODE_RE = /^[A-Za-z0-9_-]{22}$/;

/** Cheap shape check before a database lookup; a code of any other shape cannot exist. */
function looksLikeCode(value) {
    return typeof value === 'string' && CODE_RE.test(value);
}

// --- Validation -------------------------------------------------------------------

// Everything except a line feed. A message is printed on a card and embedded in a
// transaction; a tab or an escape character has no business in either.
const CONTROL_CHARS_RE = /[\u0000-\u0009\u000B-\u001F\u007F]/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

function fail(error, status = 400, code) {
    return { ok: false, error, status, ...(code ? { code } : {}) };
}

/** `n` calendar months after `date`, clamped to the last day of a shorter month. */
function addMonths(date, n) {
    const r = new Date(date.getTime());
    const day = r.getUTCDate();
    r.setUTCDate(1);
    r.setUTCMonth(r.getUTCMonth() + n);
    const lastDay = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
    r.setUTCDate(Math.min(day, lastDay));
    return r;
}

function cleanLine(value, { min, max, label }) {
    if (value === undefined || value === null) value = '';
    if (typeof value !== 'string') return { error: `${label} must be text.` };
    const text = value.replace(/\s+/g, ' ').trim();
    if (CONTROL_CHARS_RE.test(text)) return { error: `${label} contains characters that cannot be printed.` };
    const length = [...text].length;
    if (length < min) return { error: `${label} is required.` };
    if (length > max) return { error: `${label} must be at most ${max} characters.` };
    return { text };
}

function validateShipping(shipping, config) {
    if (!shipping || typeof shipping !== 'object' || Array.isArray(shipping)) {
        return { error: 'A postal address is required to have the card posted.' };
    }
    const fields = [
        ['name', { min: 1, max: 80, label: 'Name' }],
        ['line1', { min: 1, max: 100, label: 'Street and number' }],
        ['line2', { min: 0, max: 100, label: 'Address line 2' }],
        ['postcode', { min: 1, max: 16, label: 'Postcode' }],
        ['city', { min: 1, max: 80, label: 'City' }],
    ];
    const out = {};
    for (const [key, rules] of fields) {
        const cleaned = cleanLine(shipping[key], rules);
        if (cleaned.error) return { error: cleaned.error };
        out[key] = cleaned.text;
    }
    const country = typeof shipping.country === 'string' ? shipping.country.trim().toUpperCase() : '';
    if (!config.GIFT_SHIP_COUNTRIES.includes(country)) {
        return { error: 'We cannot post a card to that country yet. You can print the card at home instead.' };
    }
    out.country = country;
    return { shipping: out };
}

/**
 * Checks a gift order and returns it normalised — or the reason it is refused.
 *
 * Runs BEFORE anything is priced, and long before an address or an invoice exists. Every
 * value that decides what the giver pays, what the recipient gets, or when, is settled
 * here; nothing downstream re-reads the request body.
 *
 * `limits` is routes/api.js readPayloadLimits(): the live text limit, in on-chain bytes.
 *
 * @returns {{ok: true, order: object} | {ok: false, error: string, status: number, code?: string}}
 */
function validateOrder(body, config = appConfig, limits, now = new Date()) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('The order is missing.');

    // --- the message --------------------------------------------------------------
    if (typeof body.message !== 'string') return fail('A message is required.');
    const message = body.message.replace(/\r\n?/g, '\n').trim();
    if (message.length === 0) return fail('A message is required.');
    if (CONTROL_CHARS_RE.test(message)) return fail('The message contains characters that cannot be printed.');
    const chars = [...message].length;
    if (chars > config.GIFT_MESSAGE_MAX_CHARS) {
        return fail(`The message must be at most ${config.GIFT_MESSAGE_MAX_CHARS} characters (this one is ${chars}).`);
    }
    // The on-chain byte count, and the same ceiling an ordinary text order is held to.
    const payloadCheck = payload.validate(message, 'text', limits);
    if (!payloadCheck.ok) return fail(payloadCheck.error);

    // --- the gift -----------------------------------------------------------------
    const giftSats = body.giftSats;
    if (!Number.isInteger(giftSats)) return fail('giftSats must be a whole number of sats.');
    if (giftSats < config.GIFT_MIN_SATS || giftSats > config.GIFT_MAX_SATS) {
        return fail(`A gift must be between ${config.GIFT_MIN_SATS} and ${config.GIFT_MAX_SATS} sats.`);
    }

    // --- the reserve: the fee rate the claim transaction will be built at -----------
    let feeRate = body.feeRate;
    if (feeRate === undefined || feeRate === null) feeRate = config.DEFAULT_FEE_RATE;
    if (!Number.isInteger(feeRate)) return fail('feeRate must be an integer number of sats/vByte.');
    if (feeRate < config.MIN_FEE_RATE || feeRate > config.MAX_FEE_RATE) {
        return fail(`feeRate must be between ${config.MIN_FEE_RATE} and ${config.MAX_FEE_RATE} sats/vByte.`);
    }

    // --- the card -----------------------------------------------------------------
    const cardOption = body.cardOption;
    if (cardOption !== 'A' && cardOption !== 'B') return fail("cardOption must be 'A' (posted) or 'B' (print at home).");
    const motif = typeof body.motif === 'number' ? String(body.motif) : body.motif;
    if (!config.GIFT_MOTIFS.includes(motif)) return fail('That motif does not exist.');
    const lang = body.lang === undefined || body.lang === null ? 'de' : body.lang;
    if (lang !== 'de' && lang !== 'en') return fail("lang must be 'de' or 'en'.");

    let shipping = null;
    if (cardOption === 'A') {
        const checked = validateShipping(body.shipping, config);
        if (checked.error) return fail(checked.error);
        shipping = checked.shipping;
    }

    // --- when the code works ----------------------------------------------------------
    let redeemableFrom = null;
    if (body.redeemableFrom !== undefined && body.redeemableFrom !== null && body.redeemableFrom !== '') {
        if (typeof body.redeemableFrom !== 'string' || !ISO_INSTANT_RE.test(body.redeemableFrom)) {
            return fail('redeemableFrom must be a date, e.g. 2026-12-24 or 2026-12-24T00:00:00+01:00.');
        }
        const at = new Date(body.redeemableFrom);
        if (!Number.isFinite(at.getTime())) return fail('redeemableFrom is not a valid date.');
        // A date that has already begun means "now": the giver picked today.
        if (at.getTime() > now.getTime()) redeemableFrom = at;
    }
    const expiryMonths = body.expiryMonths;
    if (!config.GIFT_EXPIRY_MONTHS.includes(expiryMonths)) {
        return fail(`expiryMonths must be one of ${config.GIFT_EXPIRY_MONTHS.join(', ')}.`);
    }
    const expiresAt = addMonths(redeemableFrom || now, expiryMonths);
    if (expiresAt.getTime() - now.getTime() > config.GIFT_MAX_HOLD_MS) {
        return fail('A gift can be held for at most one year from today. Choose an earlier start date or a shorter validity.');
    }

    // --- how it is paid -----------------------------------------------------------
    const cardPayment = body.cardPayment;
    if (cardPayment !== 'bitcoin' && cardPayment !== 'stripe') {
        return fail("cardPayment must be 'bitcoin' or 'stripe'.");
    }
    const paymentMethod = body.paymentMethod;
    if (paymentMethod !== 'onchain' && paymentMethod !== 'lightning') {
        return fail("paymentMethod must be 'onchain' or 'lightning'.");
    }

    return {
        ok: true,
        order: {
            message,
            messageBytes: payloadCheck.bytes,
            giftSats,
            feeRate,
            cardOption,
            motif,
            lang,
            shipping,
            redeemableFrom: redeemableFrom ? redeemableFrom.toISOString() : null,
            expiryMonths,
            expiresAt: expiresAt.toISOString(),
            cardPayment,
            paymentMethod,
            cardEurCents: config.GIFT_CARD_EUR_CENTS[cardOption],
            shippingEurCents: cardOption === 'A' ? config.GIFT_SHIPPING_EUR_CENTS : 0,
        },
    };
}

// --- Holding ------------------------------------------------------------------------

/**
 * Called by whichever path just recorded a gift's payment and moved its row to
 * 'gift_held'. Stamps the gift, writes the event, tells the operator.
 *
 * NEVER THROWS and never rejects: it runs inside the webhook handler and inside
 * lightning.js recordPayment, and a problem here must not look like a failed payment. The
 * money state is already safe by the time this is called — the row's status is — so
 * everything below is bookkeeping that the order view can also read off the row itself.
 */
async function onHeld(db, row, config = appConfig, { paidSats } = {}) {
    try {
        const now = new Date().toISOString();
        await dbRun(
            db,
            `UPDATE gifts
             SET heldAt = COALESCE(heldAt, ?),
                 cardPaidAt = CASE WHEN cardPayment = 'bitcoin' THEN COALESCE(cardPaidAt, ?) ELSE cardPaidAt END
             WHERE id = ?`,
            [now, now, row.giftId]
        );
        events.record(db, row.id, events.KINDS.GIFT_HELD,
            `${paidSats ?? '?'} sats received; ${row.amountToSend || '?'} sats held as a gift until it is claimed`);
        console.log(`[Gifts] ${row.id} is paid and held (gift ${row.giftId}).`);
        const gift = await dbGet(db, 'SELECT cardOption, cardPayment, cardPaidAt, redeemableFrom, expiresAt FROM gifts WHERE id = ?', [row.giftId]);
        notifier.notifyGiftHeld({
            cardPaid: gift ? !!gift.cardPaidAt : false,
            requestId: row.id,
            amount: paidSats,
            giftSats: row.amountToSend,
            message: row.message,
            paymentMethod: row.paymentMethod,
            cardOption: gift ? gift.cardOption : null,
            cardPayment: gift ? gift.cardPayment : null,
            expiresAt: gift ? gift.expiresAt : null,
        }, config);
    } catch (error) {
        console.error(`[Gifts] Could not complete the bookkeeping for held gift ${row && row.id}: ${error.message}`);
    }
}

// --- The giver's view ---------------------------------------------------------------

/**
 * Where a gift stands, in the giver's terms. Derived from the `requests` row every time —
 * never stored — so it cannot disagree with what the money paths believe.
 */
function giftState(gift, request, now = new Date()) {
    if (!request) return 'unknown';
    if (request.archivedAt) return request.paymentTxId ? 'needs_attention' : 'cancelled';
    switch (request.status) {
        case 'pending_payment':
            return request.paymentReceivedSatoshis != null
                && request.paymentReceivedSatoshis < request.requiredAmountSatoshis
                ? 'underpaid' : 'awaiting_payment';
        case 'payment_detected':
            return 'payment_seen';
        case HELD: {
            const t = now.getTime();
            if (gift.redeemableFrom && t < Date.parse(gift.redeemableFrom)) return 'held_not_yet_redeemable';
            if (t > Date.parse(gift.expiresAt)) return 'expired';
            return 'held';
        }
        case PAYING:
        case PAYOUT_UNKNOWN:
            return 'being_claimed';
        case 'payment_confirmed':
        case 'processing_op_return':
        case 'op_return_failed':
            // Reached only through a claim: a gift's own payment never puts it here.
            return 'claimed_publishing';
        case 'op_return_broadcasted':
            return 'claimed';
        case RETURNING:
            return 'returning';
        case RETURN_UNKNOWN:
            return 'return_checking';
        case 'refunded':
            return 'returned';
        default:
            return 'processing';
    }
}

/**
 * What GET /api/christmas/order/:token answers. A whitelist, built by hand, for the same
 * reason routes/api.js has PUBLIC_REQUEST_FIELDS: a column added later is private until
 * somebody decides otherwise. Neither hash, and never the claim code.
 */
function publicOrderView(gift, request, now = new Date()) {
    const state = giftState(gift, request, now);
    const awaiting = state === 'awaiting_payment' || state === 'payment_seen' || state === 'underpaid';
    const lightning = request.paymentMethod === 'lightning';
    return {
        giftId: gift.id,
        state,
        createdAt: gift.createdAt,
        cardOption: gift.cardOption,
        motif: gift.motif,
        lang: gift.lang,
        message: request.message,
        giftSats: gift.giftSats,
        reserveSats: gift.reserveSats,
        cardSats: gift.cardSats,
        cardEurCents: gift.cardEurCents,
        shippingEurCents: gift.shippingEurCents,
        cardPayment: gift.cardPayment,
        cardPaid: !!gift.cardPaidAt,
        // The card can still be paid for by credit card: while the order is open and the
        // gift has not gone back. Whether Stripe answers is found out at the click.
        canPayCard: gift.cardPayment === 'stripe' && !gift.cardPaidAt
            && ['awaiting_payment', 'payment_seen', 'underpaid', 'held', 'held_not_yet_redeemable'].includes(state),
        feeRate: request.feeRate,
        redeemableFrom: gift.redeemableFrom,
        expiresAt: gift.expiresAt,
        heldAt: gift.heldAt || (request.status === HELD ? request.paymentConfirmedAt : null),
        // What the giver can still do. A held gift can be locked and taken back — also
        // before its start date and after its expiry, which are the cases that is for.
        locked: !!gift.lockedAt,
        canLock: request.status === HELD,
        canTakeBack: request.status === HELD && !request.archivedAt,
        // Option B: the giver prints the card themselves, from the moment both parts are
        // paid until the gift is redeemed or taken back. Option A: whether we posted it.
        printable: gift.cardOption === 'B' && isPrintable(gift, request),
        posted: gift.cardOption === 'A' ? !!gift.postedAt : null,
        // A gift goes back the way it was paid, and it is exactly the gift that goes back.
        takeBackVia: lightning ? 'lightning' : 'onchain',
        takeBackSats: gift.giftSats,
        claimed: gift.claimedAt ? {
            at: gift.claimedAt,
            method: gift.claimMethod,
            txId: request.opReturnTxId || null,
        } : null,
        returned: gift.returnedAt ? { at: gift.returnedAt, reference: request.refundTxId || null } : null,
        payment: {
            requestId: request.id,
            method: lightning ? 'lightning' : 'onchain',
            requiredAmountSatoshis: request.requiredAmountSatoshis,
            receivedSatoshis: request.paymentReceivedSatoshis ?? null,
            // Only while it can still be paid, and never a Lightning order's derived
            // address — nothing watches it (see routes/api.js publicRequestView).
            address: awaiting && !lightning ? request.address : undefined,
            invoice: awaiting && lightning ? request.lnInvoice : undefined,
            invoiceExpiresAt: awaiting && lightning ? request.lnInvoiceExpiresAt : undefined,
        },
        shipping: gift.cardOption === 'A' && !gift.shipRedactedAt ? {
            name: gift.shipName,
            line1: gift.shipLine1,
            line2: gift.shipLine2,
            postcode: gift.shipPostcode,
            city: gift.shipCity,
            country: gift.shipCountry,
        } : null,
    };
}

// --- The card itself --------------------------------------------------------------------

/**
 * The link the card's QR code carries. The code is in the FRAGMENT: a browser never sends
 * that part to a server, so opening the link puts the code in no access log and no
 * Referer header; the page reads it and asks the API.
 *
 * THIS FORMAT IS PRINTED ON PAPER. Changing it orphans every card already made.
 */
function claimUrl(giftId, config = appConfig) {
    return `${config.PUBLIC_BASE_URL}/g#${claimCode(giftId, config)}`;
}

/**
 * Whether a card for this gift may exist right now: both parts are paid and the gift is
 * waiting to be redeemed. Before that there is nothing to give away; after it the code is
 * spent, and a freshly printed card would be a lie.
 */
function isPrintable(gift, request) {
    return !!gift && !!request && request.status === HELD && !request.archivedAt && !!gift.cardPaidAt;
}

/**
 * Everything that is printed on a card. The only place outside the recipient's own request
 * where a claim code leaves the service — so it is handed out only by the two callers that
 * print: the giver of a print-at-home card, and the operator.
 */
function printView(gift, request, config = appConfig) {
    return {
        cardOption: gift.cardOption,
        motif: gift.motif,
        lang: gift.lang,
        message: request.message,
        giftSats: gift.giftSats,
        redeemableFrom: gift.redeemableFrom,
        expiresAt: gift.expiresAt,
        claimUrl: claimUrl(gift.id, config),
    };
}

/** The gift and its request for an order link, or null. The token is hashed, never compared raw. */
async function findByOrderToken(db, token) {
    if (!looksLikeCode(token)) return null;
    const gift = await dbGet(db, 'SELECT * FROM gifts WHERE orderTokenHash = ?', [hashCode(token)]);
    if (!gift) return null;
    const request = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [gift.requestId]);
    if (!request) return null;
    return { gift, request };
}

// --- Retention ----------------------------------------------------------------------

/**
 * Clears the postal address of a gift order that was never paid and is closed for good.
 *
 * Somebody typed a name and a home address to see a price and then left, or cancelled, or
 * let a Lightning invoice run out. Nothing will ever be posted to it. The request row's
 * own content waits 180 days for redaction (cleanup.js); a home address does not get to.
 * The same four money guards every archive pass carries decide what "never paid" means.
 *
 * @returns {Promise<number>} how many addresses were cleared
 */
async function redactAbandonedShipping(db) {
    const result = await dbRun(
        db,
        `UPDATE gifts
         SET shipName = NULL, shipLine1 = NULL, shipLine2 = NULL, shipPostcode = NULL,
             shipCity = NULL, shipCountry = NULL, shipRedactedAt = ?
         WHERE shipRedactedAt IS NULL
           AND shipName IS NOT NULL
           AND requestId IN (
               SELECT id FROM requests
               WHERE archivedAt IS NOT NULL
                 AND paymentTxId IS NULL
                 AND paymentReceivedSatoshis IS NULL
                 AND opReturnTxId IS NULL
                 AND refundTxId IS NULL
           )`,
        [new Date().toISOString()]
    );
    if (result.changes > 0) {
        console.log(`[Gifts] Cleared the postal address of ${result.changes} unpaid, closed gift order(s).`);
    }
    return result.changes;
}

// How long a posted card's address is kept: long enough to answer "it never arrived".
const POSTED_ADDRESS_DAYS = 60;

/**
 * Clears the postal address of a card that no longer needs one: posted more than 60 days
 * ago, or never posted and never going to be, because the gift went back to its giver.
 *
 * @returns {Promise<number>} how many addresses were cleared
 */
async function redactFinishedShipping(db, now = new Date()) {
    const cutoff = new Date(now.getTime() - POSTED_ADDRESS_DAYS * 86400000).toISOString();
    const result = await dbRun(
        db,
        `UPDATE gifts
         SET shipName = NULL, shipLine1 = NULL, shipLine2 = NULL, shipPostcode = NULL,
             shipCity = NULL, shipCountry = NULL, shipRedactedAt = ?
         WHERE shipRedactedAt IS NULL
           AND shipName IS NOT NULL
           AND (
               (postedAt IS NOT NULL AND postedAt < ?)
               OR (postedAt IS NULL AND requestId IN (SELECT id FROM requests WHERE status = 'refunded' AND refundTxId IS NOT NULL))
           )`,
        [now.toISOString(), cutoff]
    );
    if (result.changes > 0) {
        console.log(`[Gifts] Cleared the postal address of ${result.changes} gift(s) whose card is long posted or will never be.`);
    }
    return result.changes;
}

module.exports = {
    HELD,
    PAYING,
    PAYOUT_UNKNOWN,
    RETURNING,
    RETURN_UNKNOWN,
    isGiftOnlyStatus,
    PAID_STATUS_SQL,
    isGiftRow,
    claimCode,
    orderToken,
    hashCode,
    looksLikeCode,
    addMonths,
    validateOrder,
    onHeld,
    giftState,
    publicOrderView,
    findByOrderToken,
    redactAbandonedShipping,
    redactFinishedShipping,
    claimUrl,
    isPrintable,
    printView,
};
