// backend/src/alerts.js
//
// Computes the current list of things that need a human, straight from the database.
//
// Deliberately derived from stored state rather than from log lines: a restart wipes
// logs, and the failure this whole change set exists to prevent went unnoticed for 66
// days precisely because nothing surfaced it. An alert here persists until the
// underlying row is actually resolved.

const { dbAll } = require('./db_utils');
const confirmWatch = require('./confirm_watch');

// What the stranded-money alert says about a Christmas gift that is NOT simply held —
// a payout or a return in flight or in doubt, or a claim that failed to publish.
// Keyed on the request row's status. See gift_claims.js.
// How long a held gift may wait for its card's credit-card payment before the operator is told.
const CARD_UNPAID_AFTER_MS = 24 * 60 * 60 * 1000;
// How long a fully paid posted card may wait before the operator is reminded to post it.
const CARD_UNPOSTED_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

const GIFT_STATUS_DETAIL = {
    gift_paying: { critical: false, text: 'A gift: its Lightning payout to the recipient is in progress.' },
    gift_returning: { critical: false, text: 'A gift: it is being returned to its giver.' },
    gift_payout_unknown: {
        critical: true,
        text: "A gift: a Lightning payout to the recipient was attempted and its outcome is UNKNOWN. Check phoenixd's outgoing payments, then settle it as paid or not paid. Nothing retries it.",
    },
    gift_return_unknown: {
        critical: true,
        text: 'A gift: it was being returned to its giver and the outcome is UNKNOWN. Check whether the return went through, then settle it as returned or not returned. Nothing retries it.',
    },
};

// How long a request may sit mid-fulfilment or mid-refund before it counts as stuck.
const STUCK_AFTER_MS = 30 * 60 * 1000;

function sats(n) {
    return n === null || n === undefined ? 'unknown' : `${n} sats`;
}

/**
 * @returns {Promise<{alerts: object[], counts: object}>} highest severity first
 */
async function computeAlerts(db, config = {}) {
    const alerts = [];
    const maxAttempts = config.MAX_FULFILL_ATTEMPTS || 3;
    const stuckCutoff = new Date(Date.now() - STUCK_AFTER_MS).toISOString();

    // --- The one that actually matters: money in, nothing out ------------
    // A Christmas gift that is paid and waiting to be claimed is not stranded: it is doing
    // what it was bought to do. The last term is the same narrow exception, for the same
    // reason, as reconcile.js reportStrandedFunds. Held gifts get their own section below.
    const stranded = await dbAll(
        db,
        `SELECT id, address, status, failureReason, refundFailureReason,
                paymentReceivedSatoshis, requiredAmountSatoshis, refundAddress,
                attemptCount, createdAt, paymentMethod, lnRefundAddress, pendingTxId, archivedAt, giftId
         FROM requests
         WHERE paymentTxId IS NOT NULL
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND NOT (giftId IS NOT NULL AND status = 'gift_held')
         ORDER BY createdAt ASC`
    );

    // For the gifts among them: what was paid out, and what last went wrong. Read
    // separately and guarded, so a problem with `gifts` cannot cost the list itself.
    const giftFacts = new Map();
    try {
        const rows = await dbAll(
            db,
            `SELECT g.requestId, g.giftSats, g.payoutRef, g.payoutFailure, g.claimMethod
             FROM gifts g JOIN requests r ON r.id = g.requestId
             WHERE r.paymentTxId IS NOT NULL AND r.opReturnTxId IS NULL AND r.refundTxId IS NULL`
        );
        for (const g of rows) giftFacts.set(g.requestId, g);
    } catch (error) {
        console.error(`[Alerts] Could not read gift details: ${error.message}`);
    }

    for (const r of stranded) {
        const underpaid = r.paymentReceivedSatoshis != null
            && r.paymentReceivedSatoshis < r.requiredAmountSatoshis;
        const exhausted = (r.attemptCount || 0) >= maxAttempts;
        const giftStatus = GIFT_STATUS_DETAIL[r.status] || null;
        const gift = giftFacts.get(r.id) || null;

        let detail;
        if (underpaid) {
            detail = `Customer underpaid: sent ${sats(r.paymentReceivedSatoshis)} of ${sats(r.requiredAmountSatoshis)} required. `
                + `Their money is held. Either they top it up, or you refund them.`;
        } else if (r.status === 'refund_failed') {
            detail = `Delivery failed AND the refund failed. Reason: ${r.refundFailureReason || 'unknown'}. Needs manual handling.`;
        } else if (exhausted) {
            detail = `Delivery failed ${r.attemptCount} times and will not be retried automatically. `
                + `Reason: ${r.failureReason || 'unknown'}.`;
        } else {
            detail = `Paid but not yet delivered. Reason: ${r.failureReason || 'awaiting processing'}. `
                + `Automatic retry is still in progress (${r.attemptCount || 0}/${maxAttempts}).`;
        }

        const lightning = r.paymentMethod === 'lightning';
        // A gift that has been held is past the point where "refund the payer" means
        // anything; the refund sentences below are for orders, and for a gift that never
        // was held (underpaid, or paid after it was withdrawn).
        const heldGift = !!r.giftId && r.status !== 'pending_payment' && r.status !== 'payment_detected';
        if (lightning && !heldGift) {
            // A Lightning order has no payer address on the chain. Its refund goes to a
            // Lightning address the customer types in, so the useful thing to say is
            // whether they have, and what happened when we tried.
            if (r.pendingTxId) {
                detail += ` Paid over Lightning. A treasury transaction (${r.pendingTxId}) was signed for it and may already be on-chain — check before publishing again or refunding.`;
            } else if (/^ln_refund_outcome_unknown/.test(r.refundFailureReason || '')) {
                detail += ' Paid over Lightning. A refund payment was attempted and its outcome is UNKNOWN — check phoenixd\'s outgoing payments before refunding again.';
            } else if (r.lnRefundAddress) {
                detail += ` Paid over Lightning. Refund address: ${r.lnRefundAddress}.`;
            } else if (r.archivedAt) {
                detail += ' Paid over Lightning AFTER the order was withdrawn or its invoice ran out, so it will not be published. '
                    + 'The customer\'s order page asks for a Lightning address; if they do not come back, refund it from here with one they give you.';
            } else if (exhausted || r.status === 'op_return_failed') {
                detail += ' Paid over Lightning. Waiting for the customer to enter a Lightning address for the refund on their order page.';
            } else {
                detail += ' Paid over Lightning.';
            }
        } else if (!lightning && !r.refundAddress && !r.giftId) {
            detail += ' No refund address on record, so it cannot be refunded automatically.';
        }

        if (giftStatus) {
            // A gift mid-payout or mid-return is not "awaiting processing"; say what it is.
            detail = `${giftStatus.text}${gift && gift.payoutFailure ? ` Last result: ${gift.payoutFailure}.` : ''}`;
        } else if (heldGift) {
            if (r.pendingTxId) {
                detail += ` A treasury transaction (${r.pendingTxId}) was signed for it and may already be on-chain — check before doing anything else.`;
            }
            // A claimed gift that has not been published. It is never refunded
            // automatically, and whether the gift itself is already with its recipient
            // decides what the operator may do with it.
            detail += gift && gift.payoutRef
                ? ` This is a claimed gift, and the gift itself (${sats(gift.giftSats)}) has ALREADY been paid to its recipient over Lightning — only the message is unpublished. Fulfil it; never refund or release it.`
                : ' This is a claimed gift. It is never refunded automatically: fulfil it again, or release it so it can be claimed again or taken back.';
        }

        alerts.push({
            severity: (exhausted || r.status === 'refund_failed' || underpaid || (giftStatus && giftStatus.critical)) ? 'critical' : 'warning',
            kind: underpaid ? 'underpaid' : 'funds_held',
            requestId: r.id,
            title: underpaid
                ? `Underpaid order holding ${sats(r.paymentReceivedSatoshis)}`
                : `Order holding ${sats(r.paymentReceivedSatoshis)} with nothing delivered`,
            detail,
            address: r.address,
            since: r.createdAt,
        });
    }

    // --- Held gifts that need a look ---------------------------------------
    //
    // A held gift is excluded from the list above, so the two ways one can go wrong are
    // raised here instead. Both clear by themselves when the gift is claimed or returned.
    //
    //   - Past its expiry and still held. Nothing returns it automatically, on purpose
    //     (CHRISTMAS_PLAN.md): the giver takes it back. Until they do the service is
    //     holding somebody's money with no deadline, and the operator should know.
    //   - Held with no `gifts` row. Cannot happen through intake — the row is inserted
    //     before any address or invoice is shown — so if it does, a human needs to see it.
    //   - Held for a day with its card still not paid for by credit card. The recipient
    //     cannot redeem it, and for a posted card nothing is posted. Usually the giver
    //     closed the payment page; they can pay from their order page or take the gift back.
    //   - A posted card (option A), fully paid for two days and not marked as posted.
    //
    // Its own try/catch: this is the one query here that reads a second table, and a
    // problem with `gifts` must not take the stranded-money list above down with it.
    let heldGifts = [];
    try {
        heldGifts = await dbAll(
            db,
            `SELECT r.id, r.amountToSend, r.paymentReceivedSatoshis, r.paymentConfirmedAt, r.createdAt,
                    g.id AS giftRowId, g.expiresAt, g.heldAt, g.cardOption, g.cardPaidAt, g.postedAt,
                    (g.expiresAt < ?) AS expired
             FROM requests r LEFT JOIN gifts g ON g.id = r.giftId
             WHERE r.giftId IS NOT NULL AND r.status = 'gift_held'
               AND r.opReturnTxId IS NULL AND r.refundTxId IS NULL
               AND (g.id IS NULL OR g.expiresAt < ?
                    OR (g.cardPayment = 'stripe' AND g.cardPaidAt IS NULL
                        AND COALESCE(g.heldAt, r.paymentConfirmedAt, r.createdAt) < ?)
                    OR (g.cardOption = 'A' AND g.postedAt IS NULL AND g.cardPaidAt IS NOT NULL
                        AND g.cardPaidAt < ? AND COALESCE(g.heldAt, r.paymentConfirmedAt, r.createdAt) < ?))
             ORDER BY r.createdAt ASC`,
            [new Date().toISOString(), new Date().toISOString(), new Date(Date.now() - CARD_UNPAID_AFTER_MS).toISOString(),
                new Date(Date.now() - CARD_UNPOSTED_AFTER_MS).toISOString(), new Date(Date.now() - CARD_UNPOSTED_AFTER_MS).toISOString()]
        );
    } catch (error) {
        console.error(`[Alerts] Could not read held gifts: ${error.message}`);
    }
    for (const r of heldGifts) {
        if (!r.giftRowId) {
            alerts.push({
                severity: 'critical',
                kind: 'gift_record_missing',
                requestId: r.id,
                title: `Held gift of ${sats(r.amountToSend)} has no gift record`,
                detail: `The payment (${sats(r.paymentReceivedSatoshis)}) is held, but the order's gift details are missing, so it can be neither claimed nor returned by its giver. Needs manual handling.`,
                since: r.paymentConfirmedAt || r.createdAt,
            });
        } else if (!r.expired && r.cardPaidAt) {
            alerts.push({
                severity: 'warning',
                kind: 'gift_card_to_post',
                requestId: r.id,
                title: `A paid gift card (${sats(r.amountToSend)}) has not been posted`,
                detail: 'The gift and the card are both paid for, and the card has been waiting for two days. Print it, post it, and mark it as posted.',
                since: r.cardPaidAt,
            });
        } else if (!r.expired) {
            alerts.push({
                severity: 'info',
                kind: 'gift_card_unpaid',
                requestId: r.id,
                title: `Gift of ${sats(r.amountToSend)} is held, but its card is not paid for`,
                detail: `The bitcoin arrived; the credit-card payment for the card did not. The gift cannot be redeemed${r.cardOption === 'A' ? ' and the card is not to be posted' : ''} until it does. The giver can pay from their order page, or take the gift back.`,
                since: r.heldAt || r.paymentConfirmedAt || r.createdAt,
            });
        } else {
            alerts.push({
                severity: 'info',
                kind: 'gift_expired',
                requestId: r.id,
                title: `Gift of ${sats(r.amountToSend)} expired unclaimed`,
                detail: `Its code stopped working on ${String(r.expiresAt).slice(0, 10)}. The money (${sats(r.paymentReceivedSatoshis)}) is still held: nothing returns it automatically, the giver takes it back from their order page.`,
                since: r.expiresAt,
            });
        }
    }

    // --- Stuck mid-operation ---------------------------------------------
    const stuck = await dbAll(
        db,
        `SELECT id, status, lastAttemptAt, createdAt FROM requests
         WHERE status IN ('processing_op_return', 'refund_processing', 'gift_paying', 'gift_returning')
           AND opReturnTxId IS NULL AND refundTxId IS NULL
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [stuckCutoff]
    );
    for (const r of stuck) {
        alerts.push({
            severity: 'warning',
            kind: 'stuck',
            requestId: r.id,
            title: `Order stuck in "${r.status.replace(/_/g, ' ')}" for over 30 minutes`,
            detail: r.status === 'gift_paying' || r.status === 'gift_returning'
                ? 'Probably interrupted by a restart. The reconciliation job will hand it to you as "outcome unknown" on its next pass; it is never retried.'
                : 'Probably interrupted by a restart. The reconciliation job should release it on its next pass.',
            since: r.lastAttemptAt || r.createdAt,
        });
    }

    // --- Broadcast, but never mined --------------------------------------
    //
    // The one failure mode this service had no detector for. Every reconcile pass filters
    // `opReturnTxId IS NULL`, so once a transaction is broadcast nothing ever looks at it
    // again — and the default fee rate is the 2 sat/vB relay floor, which is exactly the
    // tier that gets evicted from the mempool when it fills. The customer's money was
    // taken, the order reads delivered, and the message is nowhere. confirm_watch.js
    // supplies opReturnConfirmedAt; this turns its absence into something visible.
    // Bounded at BOTH ends, and the older bound matters as much as the newer one. The
    // watcher stops asking after confirm_watch.GIVE_UP_AFTER_MS, so anything older than
    // that is not "unconfirmed" — it is unchecked, and alerting on it would be a warning
    // nobody can act on and nothing can ever clear. Alerts have to stay clearable or the
    // panel becomes noise the operator learns to skip past.
    const unconfirmedCutoff = new Date(Date.now() - (config.OP_RETURN_UNCONFIRMED_ALERT_MS || 24 * 60 * 60 * 1000)).toISOString();
    const stillWatchedSince = new Date(Date.now() - confirmWatch.GIVE_UP_AFTER_MS).toISOString();
    const unmined = await dbAll(
        db,
        `SELECT id, opReturnTxId, feeRate, COALESCE(lastAttemptAt, paymentConfirmedAt, createdAt) AS broadcastAt
           FROM requests
          WHERE opReturnTxId IS NOT NULL
            AND opReturnConfirmedAt IS NULL
            AND COALESCE(lastAttemptAt, paymentConfirmedAt, createdAt) < ?
            AND COALESCE(lastAttemptAt, paymentConfirmedAt, createdAt) > ?
          ORDER BY broadcastAt ASC`,
        [unconfirmedCutoff, stillWatchedSince]
    );
    for (const r of unmined) {
        const hours = Math.floor((Date.now() - new Date(r.broadcastAt).getTime()) / 3600000);
        alerts.push({
            severity: 'warning',
            kind: 'unconfirmed_op_return',
            requestId: r.id,
            title: `Published ${hours}h ago but still not in a block`,
            detail: `Broadcast at ${r.feeRate || '?'} sat/vB and not mined since. It may simply be slow, or it may have been `
                + `dropped from the mempool — in which case the customer paid and the message is not on-chain. `
                + `Check ${r.opReturnTxId}.`,
            since: r.broadcastAt,
        });
    }

    // --- Customers who wrote to you --------------------------------------
    // Only the ones still waiting on the operator. A dismissed message keeps its text
    // and its FEEDBACK_ANSWERED event; it just stops being a warning.
    const feedback = await dbAll(
        db,
        `SELECT id, userFeedback, userFeedbackAt FROM requests
         WHERE userFeedback IS NOT NULL AND userFeedbackAckAt IS NULL
         ORDER BY userFeedbackAt DESC LIMIT 20`
    );
    for (const r of feedback) {
        alerts.push({
            severity: 'info',
            kind: 'customer_message',
            requestId: r.id,
            title: 'A customer left a message about a failed order',
            detail: r.userFeedback,
            since: r.userFeedbackAt,
        });
    }

    const order = { critical: 0, warning: 1, info: 2 };
    alerts.sort((a, b) => order[a.severity] - order[b.severity] || String(a.since).localeCompare(String(b.since)));

    const counts = {
        critical: alerts.filter((a) => a.severity === 'critical').length,
        warning: alerts.filter((a) => a.severity === 'warning').length,
        info: alerts.filter((a) => a.severity === 'info').length,
        total: alerts.length,
    };

    return { alerts, counts };
}

module.exports = { computeAlerts, STUCK_AFTER_MS };
