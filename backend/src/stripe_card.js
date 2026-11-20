// backend/src/stripe_card.js
//
// SatWire Christmas: paying for the CARD by credit card, through Stripe Checkout.
//
// Stripe sells the card — the paper, the print, the postage — for euros. It never sells
// bitcoin: the gift is always the giver's own bitcoin, paid the ordinary way (gifts.js).
// An order whose card is paid here is therefore two payments, in either order, and it is
// complete when both are in. Until the card is paid the gift can be held but not claimed
// (gift_claims.js requires gifts.cardPaidAt).
//
// THIS FILE NEVER TOUCHES MONEY THAT IS BITCOIN. It writes exactly one thing that matters:
// gifts.cardPaidAt. It is not required by any module that builds, signs, broadcasts or
// refunds, and it requires none of them.
//
// RULES IT KEEPS
//
//   - A webhook body is a doorbell. Its signature is checked, and then the only things
//     read from it are an event id and a session id. Whether the card is paid is asked of
//     Stripe itself, with our own key (getSession), and decided from that answer alone.
//   - A session pays for a gift only if Stripe says it is paid, in euros, for exactly the
//     card's price, in the mode our key is in, and carries this gift's id in metadata that
//     only our key could have written (sessionPaysGift).
//   - cardPaidAt is written by ONE conditional UPDATE, so a replayed event, the page's own
//     poll and the webhook arriving together record one payment.
//   - At most one payable session per gift: an open one is reused, an old one is expired
//     before a new one is made, and if Stripe cannot be asked no new one is made at all —
//     a second session is how a giver pays for one card twice.
//   - The Stripe account is shared with another product. Every session made here carries
//     metadata.kind = 'satwire_gift_card' and nothing that product reads; every event
//     without that kind is not ours and is answered 200 untouched.
//   - Nothing about the giver goes to Stripe: not the message, not the order link, not the
//     postal address. The gift id is a row id, not a capability — the codes are derived
//     from it under a secret Stripe never sees (gifts.js).
//   - The secret key and the signing secret are never logged and never stored.

const crypto = require('crypto');
const axios = require('axios');
const appConfig = require('./config');
const gifts = require('./gifts');
const events = require('./request_events');
const notifier = require('./notifier');
const { dbGet, dbRun } = require('./db_utils');

const KIND = 'satwire_gift_card';
const TIMEOUT_MS = 15 * 1000;
const SESSION_ID_RE = /^cs_(live|test)_[A-Za-z0-9]{8,250}$/;
const EVENT_ID_RE = /^evt_[A-Za-z0-9_]{5,250}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The events that can mean "a Checkout session has been paid". The second is for payment
// methods that settle later; sessions made here are card-only, so it should never fire,
// and it is handled the same way if it does.
const PAID_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

function refuse(status, code, error) {
    return { ok: false, status, code, error };
}

function isConfigured(config = appConfig) {
    return !!config.CARD_CHECKOUT_CONFIGURED;
}

/** What went wrong, for a log line. Never the request, so never the key. */
function describeError(error) {
    const status = error && error.response && error.response.status;
    const body = error && error.response && error.response.data;
    const message = body && body.error && typeof body.error.message === 'string' ? body.error.message : '';
    if (status) return `HTTP ${status}${message ? `: ${message.slice(0, 200)}` : ''}`;
    return String((error && (error.code || error.message)) || 'unknown error').slice(0, 200);
}

function authHeaders(config) {
    return { Authorization: `Bearer ${config.STRIPE_SECRET_KEY}` };
}

async function stripeGet(config, path) {
    return axios.get(`${config.STRIPE_API_BASE}${path}`, { headers: authHeaders(config), timeout: TIMEOUT_MS });
}

async function stripePost(config, path, pairs) {
    return axios.post(`${config.STRIPE_API_BASE}${path}`, new URLSearchParams(pairs).toString(), {
        headers: { ...authHeaders(config), 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: TIMEOUT_MS,
    });
}

function cardTotalCents(gift) {
    return (gift.cardEurCents || 0) + (gift.shippingEurCents || 0);
}

// --- Stripe calls -----------------------------------------------------------------------

/**
 * Makes a Checkout session for one gift's card: one-time, card only, euros, the price
 * fixed on the gift row when the order was written.
 *
 * @returns {Promise<{ok: true, id: string, url: string} | {ok: false, reason: string}>}
 */
async function createSession(config, gift) {
    const total = cardTotalCents(gift);
    if (!Number.isInteger(total) || total <= 0) return { ok: false, reason: 'the card has no price' };
    const german = gift.lang !== 'en';
    const cardName = gift.cardOption === 'A'
        ? (german ? 'SatWire Bitcoin-Geschenkkarte, gedruckt' : 'SatWire Bitcoin gift card, printed')
        : (german ? 'SatWire Bitcoin-Geschenkkarte zum Selbstdrucken' : 'SatWire Bitcoin gift card, print at home');
    const pairs = [
        ['mode', 'payment'],
        ['payment_method_types[0]', 'card'],
        ['locale', german ? 'de' : 'en'],
        ['client_reference_id', gift.id],
        ['metadata[kind]', KIND],
        ['metadata[satwire_gift]', gift.id],
        ['payment_intent_data[statement_descriptor_suffix]', 'SATWIRE'],
        ['payment_intent_data[description]', `SatWire gift card ${String(gift.id).slice(0, 8)}`],
        ['payment_intent_data[metadata][kind]', KIND],
        ['payment_intent_data[metadata][satwire_gift]', gift.id],
        ['line_items[0][quantity]', '1'],
        ['line_items[0][price_data][currency]', 'eur'],
        ['line_items[0][price_data][unit_amount]', String(gift.cardEurCents)],
        ['line_items[0][price_data][product_data][name]', cardName],
    ];
    if (gift.shippingEurCents > 0) {
        pairs.push(
            ['line_items[1][quantity]', '1'],
            ['line_items[1][price_data][currency]', 'eur'],
            ['line_items[1][price_data][unit_amount]', String(gift.shippingEurCents)],
            ['line_items[1][price_data][product_data][name]', german ? 'Versand' : 'Postage']
        );
    }
    pairs.push(
        // No order link in these: it is a capability, and Stripe has no business holding
        // it. The page finds its own order again (it kept the link when it was created).
        ['success_url', `${config.PUBLIC_BASE_URL}/christmas/order?card=paid`],
        ['cancel_url', `${config.PUBLIC_BASE_URL}/christmas/order?card=cancelled`],
        ['expires_at', String(Math.floor(Date.now() / 1000) + config.GIFT_CARD_CHECKOUT_MINUTES * 60)]
    );
    try {
        const res = await stripePost(config, '/v1/checkout/sessions', pairs);
        const d = res.data || {};
        if (!SESSION_ID_RE.test(String(d.id || '')) || typeof d.url !== 'string' || !/^https:\/\//.test(d.url)) {
            return { ok: false, reason: 'unrecognised answer from Stripe' };
        }
        return { ok: true, id: d.id, url: d.url };
    } catch (error) {
        return { ok: false, reason: describeError(error) };
    }
}

/** Reads one Checkout session from Stripe. The id is checked before it goes into a URL. */
async function getSession(config, sessionId) {
    if (!SESSION_ID_RE.test(String(sessionId || ''))) return { ok: false, reason: 'not a session id' };
    try {
        const res = await stripeGet(config, `/v1/checkout/sessions/${sessionId}`);
        const d = res.data || {};
        if (d.object !== 'checkout.session' || d.id !== sessionId) return { ok: false, reason: 'unrecognised answer from Stripe' };
        return { ok: true, session: d };
    } catch (error) {
        return { ok: false, reason: describeError(error) };
    }
}

async function expireSession(config, sessionId) {
    if (!SESSION_ID_RE.test(String(sessionId || ''))) return { ok: false, reason: 'not a session id' };
    try {
        await stripePost(config, `/v1/checkout/sessions/${sessionId}/expire`, []);
        return { ok: true };
    } catch (error) {
        return { ok: false, reason: describeError(error) };
    }
}

// --- Deciding -----------------------------------------------------------------------------

/**
 * Whether a session — as STRIPE describes it, fetched with our key — pays for this gift's
 * card. Every term is a way a "paid" could otherwise be accepted that is not this card's
 * price, paid, for this gift.
 */
function sessionPaysGift(session, gift, config = appConfig) {
    const no = (reason) => ({ ok: false, reason });
    if (!session || session.object !== 'checkout.session') return no('not a checkout session');
    const meta = session.metadata || {};
    if (meta.kind !== KIND || meta.satwire_gift !== gift.id) return no('not for this gift');
    if (session.mode !== 'payment') return no('not a one-time payment');
    if (session.payment_status !== 'paid') return no('not paid');
    if (session.currency !== 'eur') return no(`paid in ${session.currency}, not eur`);
    if (session.amount_total !== cardTotalCents(gift)) return no(`paid ${session.amount_total}, the card is ${cardTotalCents(gift)}`);
    if (session.livemode !== String(config.STRIPE_SECRET_KEY).startsWith('sk_live_')) return no('wrong mode (live/test)');
    return { ok: true };
}

/**
 * Records that a gift's card has been paid for. One conditional UPDATE; a second caller
 * changes nothing. A DIFFERENT session paying for a card already paid is a second charge
 * for one card — recorded and reported, so the operator can refund it.
 */
async function recordCardPaid(db, config, gift, session) {
    const now = new Date().toISOString();
    const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent.slice(0, 120) : null;
    const write = await dbRun(
        db,
        `UPDATE gifts SET cardPaidAt = ?, stripeSessionId = ?, stripePaymentIntent = ?
         WHERE id = ? AND cardPayment = 'stripe' AND cardPaidAt IS NULL`,
        [now, session.id, paymentIntent, gift.id]
    );
    const euros = (cardTotalCents(gift) / 100).toFixed(2);
    if (write.changes === 1) {
        events.record(db, gift.requestId, events.KINDS.GIFT_CARD_PAID, `${euros} EUR by credit card, session ${session.id}`);
        console.log(`[Stripe] Card for gift ${gift.id} is paid (${euros} EUR).`);
        notifier.notifyGiftCardPaid({ requestId: gift.requestId, euros, cardOption: gift.cardOption, held: !!gift.heldAt }, config);
        return { recorded: true };
    }
    const fresh = await dbGet(db, 'SELECT cardPaidAt, stripeSessionId, cardPayment FROM gifts WHERE id = ?', [gift.id]);
    if (fresh && fresh.cardPayment === 'stripe' && fresh.cardPaidAt && fresh.stripeSessionId && fresh.stripeSessionId !== session.id) {
        events.record(db, gift.requestId, events.KINDS.GIFT_CARD_PAID_TWICE,
            `a second session paid for this card: ${session.id}${paymentIntent ? `, payment ${paymentIntent}` : ''} — refund it in Stripe`);
        console.error(`[Stripe] Card for gift ${gift.id} was paid a SECOND time (session ${session.id}). Refund it.`);
        notifier.notifyGiftCardPaidTwice({ requestId: gift.requestId, euros, sessionId: session.id, paymentIntent }, config);
        return { recorded: false, duplicate: true };
    }
    return { recorded: false };
}

// --- The pull path --------------------------------------------------------------------------

const lastSync = new Map(); // giftId -> ms
const SYNC_EVERY_MS = 20 * 1000;

/**
 * Asks Stripe whether a gift's open session has been paid, and records it if so. For the
 * webhook that never arrived: the giver's page and the recipient's page both call this.
 *
 * Never throws. At most one Stripe call per gift every 20 seconds, however often a page
 * polls. Returns the gift row as it now stands.
 */
async function syncCard(db, config, gift) {
    try {
        if (!isConfigured(config) || !gift || gift.cardPayment !== 'stripe' || gift.cardPaidAt || !gift.stripeSessionId) return gift;
        const now = Date.now();
        if (now - (lastSync.get(gift.id) || 0) < SYNC_EVERY_MS) return gift;
        lastSync.set(gift.id, now);
        if (lastSync.size > 5000) for (const [id, at] of lastSync) if (now - at > SYNC_EVERY_MS) lastSync.delete(id);
        const fetched = await getSession(config, gift.stripeSessionId);
        if (!fetched.ok || !sessionPaysGift(fetched.session, gift, config).ok) return gift;
        await recordCardPaid(db, config, gift, fetched.session);
        return (await dbGet(db, 'SELECT * FROM gifts WHERE id = ?', [gift.id])) || gift;
    } catch (error) {
        console.warn(`[Stripe] Could not check the card payment of gift ${gift && gift.id}: ${error.message}`);
        return gift;
    }
}

// --- The giver starts paying -------------------------------------------------------------

// The statuses in which paying for the card is pointless: the gift has gone back, or is
// on its way back.
const CLOSED_STATUSES = new Set(['refunded', 'refund_processing', 'refund_failed', gifts.RETURNING, gifts.RETURN_UNKNOWN]);

const inFlight = new Map(); // giftId -> Promise

/**
 * Gives the giver a Checkout page for their card: the open one if there is one, otherwise
 * a new one. One caller at a time per gift.
 *
 * @returns {Promise<{ok: true, url: string} | {ok: false, status: number, code: string, error: string}>}
 */
function startCheckout(db, config, found) {
    const id = found.gift.id;
    if (inFlight.has(id)) return inFlight.get(id);
    const run = startCheckoutOnce(db, config, found).finally(() => inFlight.delete(id));
    inFlight.set(id, run);
    return run;
}

async function startCheckoutOnce(db, config, { gift, request }) {
    const unavailable = () => refuse(503, 'card_payment_unavailable', 'Paying by credit card is not available right now. Please try again in a few minutes.');
    if (gift.cardPayment !== 'stripe') return refuse(409, 'not_card_order', 'The card of this order is paid for in bitcoin, together with the gift.');
    if (gift.cardPaidAt) return refuse(409, 'already_paid', 'This card has already been paid for.');
    if (request.archivedAt || request.refundTxId || CLOSED_STATUSES.has(request.status)) {
        return refuse(409, 'order_closed', 'This order is closed. Its card can no longer be paid for.');
    }
    if (Date.parse(gift.expiresAt) <= Date.now()) {
        return refuse(409, 'order_closed', 'This gift has expired. Its card can no longer be paid for.');
    }
    if (!isConfigured(config)) return unavailable();

    if (gift.stripeSessionId) {
        // Before anything new is made: what became of the last one? If Stripe cannot say,
        // nothing new is made — the last one may be paid, or about to be.
        const current = await getSession(config, gift.stripeSessionId);
        if (!current.ok) {
            console.warn(`[Stripe] Could not read session of gift ${gift.id}: ${current.reason}`);
            return unavailable();
        }
        const session = current.session;
        if (sessionPaysGift(session, gift, config).ok) {
            await recordCardPaid(db, config, gift, session);
            return refuse(409, 'already_paid', 'This card has already been paid for.');
        }
        if (session.status === 'complete') {
            // Completed, and not a payment of this card's price: nothing a giver can fix.
            console.error(`[Stripe] Session ${session.id} of gift ${gift.id} is complete but does not pay for the card (${sessionPaysGift(session, gift, config).reason}).`);
            return refuse(409, 'needs_attention', 'This payment needs a look from us. Please get in touch.');
        }
        if (session.status === 'open') {
            const stillGood = typeof session.url === 'string' && session.expires_at * 1000 > Date.now() + 5 * 60 * 1000;
            if (stillGood) return { ok: true, url: session.url };
            const expired = await expireSession(config, session.id);
            if (!expired.ok) {
                console.warn(`[Stripe] Could not expire session ${session.id}: ${expired.reason}`);
                return unavailable();
            }
        }
    }

    const created = await createSession(config, gift);
    if (!created.ok) {
        console.error(`[Stripe] Could not create a checkout session for gift ${gift.id}: ${created.reason}`);
        return unavailable();
    }
    await dbRun(db, 'UPDATE gifts SET stripeSessionId = ? WHERE id = ? AND cardPaidAt IS NULL', [created.id, gift.id]);
    events.record(db, gift.requestId, events.KINDS.GIFT_CARD_CHECKOUT, `${(cardTotalCents(gift) / 100).toFixed(2)} EUR, session ${created.id}`);
    return { ok: true, url: created.url };
}

// --- The webhook ----------------------------------------------------------------------------

const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Stripe signs `<timestamp>.<raw body>` with HMAC-SHA256 under the endpoint's signing
 * secret and sends `Stripe-Signature: t=<timestamp>,v1=<hex>[,v1=<hex>…]`. Compared in
 * constant time; a timestamp more than five minutes off is refused, so a captured
 * request cannot be replayed later.
 */
function verifySignature(rawBody, header, secret, nowMs = Date.now()) {
    if (!rawBody || typeof header !== 'string' || !secret) return false;
    let timestamp = null;
    const candidates = [];
    for (const part of header.split(',')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        const key = part.slice(0, eq).trim();
        const value = part.slice(eq + 1).trim();
        if (key === 't') timestamp = value;
        else if (key === 'v1') candidates.push(value);
    }
    if (!timestamp || !/^\d{1,12}$/.test(timestamp) || candidates.length === 0) return false;
    if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
    return candidates.some((c) => /^[0-9a-f]{64}$/.test(c) && crypto.timingSafeEqual(Buffer.from(c, 'hex'), expected));
}

async function rememberEvent(db, event, giftId, sessionId, outcome) {
    await dbRun(
        db,
        'INSERT OR IGNORE INTO stripe_events (id, type, receivedAt, giftId, sessionId, outcome) VALUES (?, ?, ?, ?, ?, ?)',
        [event.id, String(event.type).slice(0, 80), new Date().toISOString(), giftId, sessionId, String(outcome).slice(0, 200)]
    );
}

/**
 * POST /api/webhook/stripe.
 *
 * Answers with the HTTP status Stripe should see: 400 for a body that is not Stripe's,
 * 200 for everything understood (including "not ours" and "already seen"), 503 when our
 * own lookup failed and Stripe should deliver it again.
 *
 * @returns {Promise<{status: number}>}
 */
async function handleWebhook(db, config, rawBody, signatureHeader) {
    if (!verifySignature(rawBody, signatureHeader, config.STRIPE_WEBHOOK_SECRET)) {
        console.warn('[Stripe] Webhook with a bad or missing signature. Ignored.');
        return { status: 400 };
    }
    let event;
    try { event = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400 }; }
    if (!event || !EVENT_ID_RE.test(String(event.id || ''))) return { status: 400 };
    if (!PAID_EVENTS.has(event.type)) return { status: 200 };

    const object = (event.data && event.data.object) || {};
    const meta = object.metadata || {};
    // The account's other product makes checkout sessions too. Not ours: not touched.
    if (meta.kind !== KIND) return { status: 200 };

    if (await dbGet(db, 'SELECT id FROM stripe_events WHERE id = ?', [event.id])) return { status: 200 };

    const giftId = String(meta.satwire_gift || '');
    const sessionId = String(object.id || '');
    if (!UUID_RE.test(giftId) || !SESSION_ID_RE.test(sessionId)) {
        await rememberEvent(db, event, null, null, 'malformed');
        return { status: 200 };
    }
    const gift = await dbGet(db, 'SELECT * FROM gifts WHERE id = ?', [giftId]);
    if (!gift) {
        console.warn(`[Stripe] Payment event for a gift that does not exist (${giftId}). Ignored.`);
        await rememberEvent(db, event, giftId, sessionId, 'unknown gift');
        return { status: 200 };
    }

    // The doorbell has rung. Now ask Stripe.
    const fetched = await getSession(config, sessionId);
    if (!fetched.ok) {
        console.warn(`[Stripe] Could not look up session ${sessionId}: ${fetched.reason}. Stripe will deliver the event again.`);
        return { status: 503 };
    }
    const pays = sessionPaysGift(fetched.session, gift, config);
    if (!pays.ok) {
        console.warn(`[Stripe] Event ${event.id} does not pay for gift ${giftId}: ${pays.reason}.`);
        await rememberEvent(db, event, giftId, sessionId, `not accepted: ${pays.reason}`);
        return { status: 200 };
    }
    const result = await recordCardPaid(db, config, gift, fetched.session);
    await rememberEvent(db, event, giftId, sessionId, result.recorded ? 'card paid' : result.duplicate ? 'paid twice' : 'already recorded');
    return { status: 200 };
}

module.exports = {
    KIND,
    isConfigured,
    cardTotalCents,
    createSession,
    getSession,
    expireSession,
    sessionPaysGift,
    recordCardPaid,
    syncCard,
    startCheckout,
    verifySignature,
    handleWebhook,
    // For the harness.
    _resetSync: () => { lastSync.clear(); },
};
