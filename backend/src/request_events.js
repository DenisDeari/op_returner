// backend/src/request_events.js
//
// Durable, append-only history of what happened to each request.
//
// The only other log in this service is event_log.js, a 300-entry in-memory ring buffer
// of console.warn/error that is wiped on every restart and is not keyed by request. It
// answers "is anything wrong right now?"; it cannot answer "what happened to this order?"
// a week later. Rows in `requests` are archived rather than deleted now, so the request
// survives forever — this makes its story survive with it.
//
// TWO RULES, both load-bearing:
//
//   1. Writing an event must never break or delay the caller. Every write here is
//      fire-and-forget and swallows its own errors. This is called from the middle of
//      building and broadcasting Bitcoin transactions; a logging problem must not be able
//      to fail a payment, and an `await` on an fsync must not be able to slow one down.
//
//   2. Only lifecycle transitions. The database runs in journal_mode=delete on the same
//      serialized handle the money paths use, so every insert is its own fsync. Recording
//      per poll, per scan or per provider attempt would put that fsync in the path of a
//      transaction build. If you find yourself adding an event inside a loop, don't.

const KINDS = Object.freeze({
    CREATED: 'created',
    WEBHOOKS_REGISTERED: 'webhooks_registered',
    WEBHOOKS_RETIRED: 'webhooks_retired',
    NOTIFICATION_REJECTED: 'notification_rejected',
    PAYMENT_DETECTED: 'payment_detected',
    PAYMENT_CONFIRMED: 'payment_confirmed',
    UNDERPAID: 'underpaid',
    FULFIL_ATTEMPT: 'fulfil_attempt',
    PUBLISHED: 'published',
    FULFIL_FAILED: 'fulfil_failed',
    REFUND_STARTED: 'refund_started',
    REFUNDED: 'refunded',
    REFUND_FAILED: 'refund_failed',
    FEEDBACK: 'feedback',
    // The operator answered that message, or judged it needed no answer. Recorded so the
    // row says a human dealt with the customer, not merely that a warning was cleared.
    FEEDBACK_ANSWERED: 'feedback_answered',
    CANCELLED: 'cancelled',
    ARCHIVED: 'archived',
    UNEXPECTED_PAYMENT: 'unexpected_payment',
    REDACTED: 'redacted',
    // The customer's wall opt-in at intake, and the operator's moderation decisions
    // afterwards. A hide is a judgement about someone's published words, so the record of
    // who did it and when has to outlive the boolean it flipped.
    WALL_OPT_IN: 'wall_opt_in',
    WALL_HIDDEN: 'wall_hidden',
    WALL_SHOWN: 'wall_shown',
    // The operator putting a message on the wall that its author never opted in to —
    // messages published before the wall existed. Kept distinct from WALL_OPT_IN so the
    // history never implies a consent that was not given, and from WALL_SHOWN, which
    // means restoring something after a hide.
    WALL_PUBLISHED_BY_OPERATOR: 'wall_published_by_operator',
    // Lightning. An invoice issued, paid, or left to expire; and the Lightning address a
    // customer gave us to send a refund to.
    LIGHTNING_INVOICE: 'lightning_invoice',
    LIGHTNING_PAID: 'lightning_paid',
    LIGHTNING_EXPIRED: 'lightning_expired',
    LIGHTNING_REFUND_ADDRESS: 'lightning_refund_address',
    // A treasury transaction signed and recorded on the row, before its broadcast.
    TREASURY_SIGNED: 'treasury_signed',
    // SatWire Christmas (gifts.js). An order for a gift card, and the moment its payment
    // was recorded and the money put on hold instead of being published.
    GIFT_ORDERED: 'gift_ordered',
    GIFT_HELD: 'gift_held',
    // Claiming and taking back (gift_claims.js). A payout is a Lightning payment to the
    // recipient; a return is the gift going back to its giver.
    GIFT_CLAIM_STARTED: 'gift_claim_started',
    GIFT_PAID_OUT: 'gift_paid_out',
    GIFT_PAYOUT_FAILED: 'gift_payout_failed',
    GIFT_PAYOUT_UNKNOWN: 'gift_payout_unknown',
    GIFT_LOCKED: 'gift_locked',
    GIFT_UNLOCKED: 'gift_unlocked',
    GIFT_RETURN_STARTED: 'gift_return_started',
    GIFT_RETURNED: 'gift_returned',
    GIFT_RETURN_FAILED: 'gift_return_failed',
    GIFT_RETURN_UNKNOWN: 'gift_return_unknown',
    // The operator settling one of the two unknown outcomes, or releasing a failed claim.
    GIFT_RESOLVED: 'gift_resolved',
    // The card paid for by credit card (stripe_card.js): a Checkout page was made, the
    // payment was recorded, or a second payment arrived for a card already paid.
    GIFT_CARD_CHECKOUT: 'gift_card_checkout',
    GIFT_CARD_PAID: 'gift_card_paid',
    GIFT_CARD_PAID_TWICE: 'gift_card_paid_twice',
    // Option A: the operator marked the printed card as posted (or took that back).
    GIFT_POSTED: 'gift_posted',
});

const MAX_DETAIL_CHARS = 2000;

/**
 * Appends one event. Never throws, never returns a promise the caller is expected to
 * await, and never reports failure upward — see rule 1 above.
 */
function record(db, requestId, kind, detail) {
    if (!db || !requestId || !kind) return;
    try {
        const text = detail == null
            ? null
            : String(typeof detail === 'object' ? safeJson(detail) : detail).slice(0, MAX_DETAIL_CHARS);
        db.run(
            'INSERT INTO request_events (requestId, at, kind, detail) VALUES (?, ?, ?, ?)',
            [requestId, new Date().toISOString(), kind, text],
            (err) => {
                if (err) console.warn(`[RequestEvents] Could not record ${kind} for ${requestId}: ${err.message}`);
            }
        );
    } catch (error) {
        console.warn(`[RequestEvents] Unexpected error recording ${kind}: ${error.message}`);
    }
}

function safeJson(value) {
    try { return JSON.stringify(value); } catch { return '[unserialisable]'; }
}

/** The full history of one request, oldest first. Read-only; used by the admin panel. */
function forRequest(db, requestId) {
    return new Promise((resolve) => {
        db.all(
            'SELECT id, at, kind, detail FROM request_events WHERE requestId = ? ORDER BY id ASC',
            [requestId],
            (err, rows) => {
                if (err) {
                    console.warn(`[RequestEvents] Could not read history for ${requestId}: ${err.message}`);
                    return resolve([]);
                }
                resolve(rows || []);
            }
        );
    });
}

module.exports = { record, forRequest, KINDS };
