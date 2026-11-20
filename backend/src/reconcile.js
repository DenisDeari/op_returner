// backend/src/reconcile.js
//
// Periodic safety net. Nothing here is the primary path — the webhook is — but every
// primary path can drop a request: a webhook that never arrives, a provider outage
// mid-broadcast, a process restart while a request holds the processing lock.
//
// Without this job a dropped request stays dropped forever. That is exactly how a paid
// request went unfulfilled and unnoticed for 66 days.
//
// Each pass:
//   1. Unsticks requests abandoned mid-fulfilment (crash or restart while locked).
//   2. Retries non-permanent failures that still have attempts left.
//   3. Refunds terminally failed requests that still hold customer funds.
//   4. Reports anything holding money with nothing delivered.

const { dbAll, dbRun } = require('./db_utils');
const { fulfillRequest } = require('./request_service');
const { attemptRefund } = require('./refund');
const chainProviders = require('./chain_providers');

// How long a request may sit in processing_op_return before we assume the worker died.
const STUCK_LOCK_MS = 30 * 60 * 1000;

// The permanent and no-refund reason lists live in failure_reasons.js, shared with
// lightning.js, which cannot require this module without a cycle.
const { isPermanentReason, isNoRefundReason } = require('./failure_reasons');
const lightning = require('./lightning');
const giftClaims = require('./gift_claims');

async function unstickAbandonedLocks(db) {
    const cutoff = new Date(Date.now() - STUCK_LOCK_MS).toISOString();

    // fulfillRequest stamps lastAttemptAt when it takes the lock, so a NULL here means a
    // row written by an older build. Fall back to createdAt rather than treating NULL as
    // "infinitely old", which would steal a lock taken seconds ago by a live worker.
    const fulfilment = await dbRun(
        db,
        `UPDATE requests SET status = 'payment_confirmed'
         WHERE status = 'processing_op_return'
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [cutoff]
    );
    if (fulfilment.changes > 0) {
        console.warn(`[Reconcile] Released ${fulfilment.changes} abandoned fulfilment lock(s).`);
    }

    // refund_processing is set by attemptRefund. If the process dies between taking that
    // lock and recording the result, nothing else in the system can ever move the row —
    // it would hold customer funds forever. Release it back to a refundable state.
    // Safe because attemptRefund re-checks the chain for unspent funds before spending,
    // so a refund that actually did broadcast will find nothing left to send.
    //
    // NOT for Lightning. An on-chain refund re-reads the chain before it spends, so
    // releasing its lock is safe; a Lightning refund is a payment phoenixd may have sent
    // while we died, and nothing here can see it. Releasing that lock would let the next
    // attempt pay a second time.
    const refunds = await dbRun(
        db,
        `UPDATE requests SET status = 'op_return_failed'
         WHERE status = 'refund_processing'
           AND refundTxId IS NULL
           AND opReturnTxId IS NULL
           AND paymentMethod IS NOT 'lightning'
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [cutoff]
    );
    if (refunds.changes > 0) {
        console.warn(`[Reconcile] Released ${refunds.changes} abandoned refund lock(s).`);
    }

    // A Lightning refund interrupted mid-payment goes to a human, with a reason that
    // neither the customer's form nor any automatic pass will retry.
    const lightningRefunds = await dbRun(
        db,
        `UPDATE requests SET status = 'refund_failed',
             refundFailureReason = 'ln_refund_outcome_unknown: interrupted while paying — check phoenixd outgoing payments before refunding again'
         WHERE status = 'refund_processing'
           AND refundTxId IS NULL
           AND opReturnTxId IS NULL
           AND paymentMethod = 'lightning'
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [cutoff]
    );
    if (lightningRefunds.changes > 0) {
        console.warn(`[Reconcile] ${lightningRefunds.changes} Lightning refund(s) were interrupted mid-payment. Marked for manual review.`);
    }

    // Christmas gifts have two locks of their own — a Lightning payout to the recipient
    // and a return to the giver. NEITHER is released back to 'gift_held', not even an
    // on-chain return: a held gift can be claimed over Lightning, so a return that did go
    // out while we died would be followed by a second payment. Both go to a human.
    const giftLocks = await giftClaims.releaseAbandonedLocks(db, cutoff);

    return fulfilment.changes + refunds.changes + lightningRefunds.changes + giftLocks;
}

/**
 * Drives requests that are paid and waiting but that no other path will pick up.
 *
 * This covers two cases that would otherwise be permanent dead ends:
 *   - a lock just released by unstickAbandonedLocks, and
 *   - a payment confirmed by the webhook where fulfilment never started (crash, restart).
 * Nothing else in the system polls 'payment_confirmed'; the webhook only drives a
 * request in the same execution in which it observes the payment.
 *
 * `archivedAt IS NULL` is load-bearing — see the note above retryFailedRequests.
 */
async function drivePaidRequests(db, rootNode, config) {
    const maxAttempts = config.MAX_FULFILL_ATTEMPTS || 3;
    const candidates = await dbAll(
        db,
        `SELECT * FROM requests
         WHERE status = 'payment_confirmed'
           AND paymentTxId IS NOT NULL
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND archivedAt IS NULL
           AND COALESCE(attemptCount, 0) < ?`,
        [maxAttempts]
    );

    let driven = 0;
    for (const request of candidates) {
        console.log(`[Reconcile] Driving paid-but-unfulfilled request ${request.id}`);
        const result = await fulfillRequest(request, db, rootNode, config);
        if (result.error === 'Lock not acquired') continue;
        driven++;
        if (result.success) {
            console.log(`[Reconcile] Fulfilled ${request.id}: ${result.opReturnTxId}`);
        }
    }
    return driven;
}

/**
 * Retries fulfilments that failed for a reason a repeat attempt could fix.
 *
 * AUTOMATION MUST NEVER PUBLISH A WITHDRAWN MESSAGE. `archivedAt IS NULL` is what enforces
 * that, here and in drivePaidRequests, and it is not defensive padding — the path is real:
 * a customer cancels an order (archived 'cancelled_by_customer', `status` deliberately left
 * alone), pays the address anyway or late, cleanup records the payment without changing
 * status, an operator force-fulfils it, and that attempt fails. The row is now
 * 'op_return_failed' with paymentTxId set — an ordinary retry candidate. Without this term
 * the scheduled pass owns it from there: it republishes a message somebody explicitly
 * withdrew, up to MAX_FULFILL_ATTEMPTS, with no human in the loop. runReconciliation is
 * called on startup, so it would fire on the very next deploy.
 *
 * refundStrandedRequests below is deliberately NOT guarded this way. Blocking the publish
 * must not also strand the customer's money — giving it back is the right outcome for an
 * order that was withdrawn, and it is the only automatic path left once these two skip it.
 */
async function retryFailedRequests(db, rootNode, config) {
    const maxAttempts = config.MAX_FULFILL_ATTEMPTS || 3;

    const candidates = await dbAll(
        db,
        `SELECT * FROM requests
         WHERE status = 'op_return_failed'
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND paymentTxId IS NOT NULL
           AND archivedAt IS NULL
           AND COALESCE(attemptCount, 0) < ?`,
        [maxAttempts]
    );

    let retried = 0;
    for (const request of candidates) {
        if (isPermanentReason(request.failureReason)) {
            // Not retryable — the refund pass below will handle it.
            continue;
        }

        // Before rebuilding a transaction, confirm the payment output has not already
        // been spent. If it has, an earlier attempt almost certainly did confirm and we
        // recorded it as a failure (e.g. the broadcast propagated but the HTTP response
        // never came back). Retrying would build a doomed double-spend, and the ensuing
        // "permanent" failure would trigger a refund of money that is no longer there.
        // Lightning orders have no payment UTXO — their paymentTxId is 'ln:<hash>' — and
        // the treasury keeps its own record of what it signed (lightning.js), so this
        // on-chain check does not apply to them.
        const spent = lightning.isLightningRow(request)
            ? { ok: false }
            : await chainProviders.isOutputSpent(request.paymentTxId, 0, config);
        if (spent.ok && spent.spent) {
            console.warn(
                `[Reconcile] NOT retrying ${request.id}: its payment output is already spent by ${spent.spentBy}. ` +
                `An earlier attempt likely succeeded — needs manual confirmation.`
            );
            await dbRun(
                db,
                `UPDATE requests SET failureReason = ?
                 WHERE id = ? AND opReturnTxId IS NULL AND refundTxId IS NULL`,
                [`inputs_already_spent: payment output spent by ${spent.spentBy} — verify on-chain before refunding`, request.id]
            );
            continue;
        }

        // Move back into the state fulfillRequest can lock, conditionally so a
        // concurrent worker cannot pick up the same request.
        const claim = await dbRun(
            db,
            `UPDATE requests SET status = 'payment_confirmed'
             WHERE id = ? AND status = 'op_return_failed' AND opReturnTxId IS NULL AND refundTxId IS NULL`,
            [request.id]
        );
        if (claim.changes === 0) continue;

        console.log(`[Reconcile] Retrying request ${request.id} (attempt ${(request.attemptCount || 0) + 1}/${maxAttempts})`);
        const result = await fulfillRequest({ ...request, status: 'payment_confirmed' }, db, rootNode, config);
        retried++;
        if (result.success) {
            console.log(`[Reconcile] Retry succeeded for ${request.id}: ${result.opReturnTxId}`);
        }
    }
    return retried;
}

/**
 * Returns the money on requests that took it and can no longer deliver.
 *
 * No `archivedAt` guard, and that is deliberate — the opposite of the two publishing
 * passes above. An archived order that holds funds is precisely one that should get its
 * money back: refusing to publish a withdrawn message must not turn into quietly keeping
 * the payment for it.
 */
//
// `giftId IS NULL`: a Christmas gift is never refunded by this pass. A gift here has been
// claimed and failed to publish; its money does not belong at the address it was paid
// from (see request_service.js and refund.js, which refuse it too).
async function refundStrandedRequests(db, rootNode, config) {
    const maxAttempts = config.MAX_FULFILL_ATTEMPTS || 3;

    // Terminally failed: either the reason can never succeed, or attempts are spent.
    const candidates = await dbAll(
        db,
        `SELECT * FROM requests
         WHERE status IN ('op_return_failed', 'refund_failed')
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND refundAddress IS NOT NULL
           AND paymentTxId IS NOT NULL
           AND giftId IS NULL`,
        []
    );

    let refunded = 0;
    for (const request of candidates) {
        const exhausted = (request.attemptCount || 0) >= maxAttempts;
        if (!exhausted && !isPermanentReason(request.failureReason)) {
            continue; // still retryable; leave it to the retry pass
        }
        // Never auto-refund when the payment UTXO is already gone: there is nothing to
        // return, and an earlier attempt may in fact have succeeded.
        if (isNoRefundReason(request.failureReason)) {
            continue;
        }
        // Don't hammer a refund that already failed for a structural reason that a
        // repeat attempt cannot change. Checked against refundFailureReason, which is
        // where the refund path records its own errors.
        if (request.status === 'refund_failed'
            && /below_dust|no_refund_address|invalid_refund_address|no_confirmed_funds/.test(request.refundFailureReason || '')) {
            continue;
        }

        const result = await attemptRefund(request, db, rootNode, config);
        if (result.ok) {
            refunded++;
            console.log(`[Reconcile] Refunded ${request.id}: ${result.refundTxId} (${result.amount} sats)`);
        }
    }
    return refunded;
}

/**
 * Anything that took money and delivered neither an OP_RETURN nor a refund.
 * Logged loudly every pass so it cannot go unnoticed.
 *
 * ONE exception, and it is as narrow as it can be made: a Christmas gift that is paid and
 * waiting to be claimed (gifts.js). It matches the three terms above by design — the money
 * is in, nothing is delivered — for as long as a year, and reporting every one of them as
 * stranded on every pass would bury the row this report exists for. It is excluded only
 * while it is BOTH a gift and in 'gift_held'; a gift in any other state is an ordinary
 * order again and is reported like one. Held gifts are counted separately, below, so they
 * are never invisible either.
 */
async function reportStrandedFunds(db) {
    const stranded = await dbAll(
        db,
        `SELECT id, address, status, failureReason, paymentReceivedSatoshis, refundAddress, createdAt
         FROM requests
         WHERE paymentTxId IS NOT NULL
           AND opReturnTxId IS NULL
           AND refundTxId IS NULL
           AND NOT (giftId IS NOT NULL AND status = 'gift_held')`,
        []
    );

    if (stranded.length === 0) return [];

    console.warn(`[Reconcile] *** ${stranded.length} request(s) hold customer funds with nothing delivered ***`);
    for (const r of stranded) {
        console.warn(
            `[Reconcile]   ${r.id} status=${r.status} received=${r.paymentReceivedSatoshis ?? 'unknown'} ` +
            `address=${r.address} refundTo=${r.refundAddress || 'UNKNOWN'} reason=${r.failureReason || 'n/a'}`
        );
    }
    return stranded;
}

/**
 * Paid Christmas gifts waiting to be claimed: how many, and how much the service is
 * holding for them. Said on every pass, because reportStrandedFunds deliberately does not.
 *
 * NOTHING IN THIS FILE ACTS ON A HELD GIFT. Every pass above selects its candidates by an
 * explicit status, and 'gift_held' is on none of those lists — that, and not this report,
 * is what keeps a gift from being published before it is claimed or refunded behind the
 * giver's back. If you add a pass, select by status the same way.
 */
async function reportHeldGifts(db) {
    const rows = await dbAll(
        db,
        `SELECT COUNT(*) AS count, COALESCE(SUM(amountToSend), 0) AS giftSats
         FROM requests
         WHERE giftId IS NOT NULL AND status = 'gift_held'
           AND opReturnTxId IS NULL AND refundTxId IS NULL`,
        []
    );
    const held = rows[0] || { count: 0, giftSats: 0 };
    return { count: held.count || 0, giftSats: held.giftSats || 0 };
}

// A pass makes real Bitcoin transactions. If one runs long, the interval timer must not
// start a second pass alongside it.
let passInFlight = false;

async function runReconciliation(db, rootNode, config) {
    if (passInFlight) {
        console.log('[Reconcile] Previous pass still running — skipping this tick.');
        return { skipped: true };
    }
    passInFlight = true;

    console.log('[Reconcile] Starting reconciliation pass...');
    try {
        const unstuck = await unstickAbandonedLocks(db);
        // Before the publishing passes, so a Lightning payment whose webhook never came
        // is recorded here and published by drivePaidRequests in the same pass. onPaid is
        // deliberately absent: drivePaidRequests is the one that publishes.
        const invoices = await lightning.pollOpenInvoices(db, config);
        const driven = await drivePaidRequests(db, rootNode, config);
        const retried = await retryFailedRequests(db, rootNode, config);
        const refunded = await refundStrandedRequests(db, rootNode, config);
        const stranded = await reportStrandedFunds(db);
        const heldGifts = await reportHeldGifts(db);

        console.log(
            `[Reconcile] Pass complete. Unstuck: ${unstuck}, driven: ${driven}, retried: ${retried}, ` +
            `refunded: ${refunded}, still stranded: ${stranded.length}` +
            (heldGifts.count ? `, gifts held: ${heldGifts.count} (${heldGifts.giftSats} sats)` : '') +
            (invoices.checked ? `, Lightning invoices checked: ${invoices.checked} (paid ${invoices.paid}, expired ${invoices.expired})` : '')
        );
        return { unstuck, driven, retried, refunded, stranded: stranded.length, heldGifts, invoices };
    } catch (error) {
        console.error('[Reconcile] Reconciliation pass failed:', error);
        return { error: error.message };
    } finally {
        passInFlight = false;
    }
}

module.exports = { runReconciliation, reportStrandedFunds, reportHeldGifts, isPermanentReason, isNoRefundReason };
