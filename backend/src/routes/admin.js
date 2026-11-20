// backend/src/routes/admin.js
const express = require('express');
const axios = require('axios');
const { dbGet, dbAll, dbRun } = require('../db_utils');
const { deleteRequest, fulfillRequest } = require('../request_service');
const { attemptRefund, OPERATOR_REFUNDABLE_STATUSES, GIFT_REFUNDABLE_STATUSES } = require('../refund');
const gifts = require('../gifts');
const qr = require('../qr');
const giftClaims = require('../gift_claims');
const { computeAlerts } = require('../alerts');
const { requireAdmin } = require('./auth');
const eventLog = require('../event_log');
const requestEvents = require('../request_events');
const webhookReconcile = require('../webhook_reconcile');
const wall = require('../wall');
const counters = require('../counters');
const { MAX_ON_CHAIN_PAYLOAD_BYTES } = require('../op_return_creator');
const lightning = require('../lightning');
const treasury = require('../treasury');
const chainProviders = require('../chain_providers');
const notifier = require('../notifier');

function createAdminRouter(db, rootNode, config) {
    const router = express.Router();

    const protect = requireAdmin(config);

    /**
     * Everything that currently needs a human, plus the recent warning/error log.
     * The alerts come from the database so they survive a restart; the events are an
     * in-memory convenience view of what the server has been saying.
     */
    router.get('/alerts', protect, async (req, res) => {
        try {
            const { alerts, counts } = await computeAlerts(db, config);
            res.status(200).json({
                counts,
                alerts,
                events: eventLog.getEvents(100),
                generatedAt: new Date().toISOString(),
            });
        } catch (error) {
            console.error('Error computing alerts:', error.message);
            res.status(500).json({ error: 'Failed to compute alerts' });
        }
    });

    /**
     * GET /api/admin/funnel?days=30 — the drop-off, day by day.
     *
     * Four numbers per day, and the only one that is new is the first:
     *
     *   visits    homepage renders           (daily_counters, server-side)
     *   quotes    requests created           (requests.createdAt — a customer who has
     *                                         seen the full price and clicked through)
     *   payOpened payment panel opened       (daily_counters, client beacon)
     *   copied    address copied             (daily_counters, client beacon)
     *   paid      requests that were paid    (requests.paymentTxId)
     *
     * visits→quotes is the composer's conversion; quotes→paid is the one that has been
     * losing two of every three orders with no explanation, and copied→paid is what tells
     * those two apart — someone who copied the address and never paid changed their mind
     * or could not pay, which is a different fix from someone who never opened the panel.
     *
     * The two beacon columns are approximate and forgeable by anyone who can POST; the
     * two from `requests` are exact. Do not mix them in one number.
     */
    router.get('/funnel', protect, async (req, res) => {
        try {
            const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
            const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

            const [counted, rows] = await Promise.all([
                counters.read(db, days),
                dbAll(db, `
                    SELECT substr(createdAt, 1, 10) AS day,
                           COUNT(*) AS quotes,
                           SUM(CASE WHEN paymentTxId IS NOT NULL THEN 1 ELSE 0 END) AS paid
                      FROM requests
                     WHERE substr(createdAt, 1, 10) >= ?
                     GROUP BY day
                `, [since]),
            ]);

            const byDay = new Map();
            const at = (day) => {
                if (!byDay.has(day)) {
                    byDay.set(day, { day, visits: 0, quotes: 0, payOpened: 0, copied: 0, paid: 0 });
                }
                return byDay.get(day);
            };
            for (const { day, counts } of counted) {
                const d = at(day);
                d.visits = counts[counters.EVENTS.HOME_VIEW] || 0;
                d.payOpened = counts[counters.EVENTS.PAY_OPENED] || 0;
                d.copied = counts[counters.EVENTS.ADDRESS_COPIED] || 0;
            }
            for (const r of rows || []) {
                const d = at(r.day);
                d.quotes = r.quotes || 0;
                d.paid = r.paid || 0;
            }

            const series = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
            const totals = series.reduce((acc, d) => ({
                visits: acc.visits + d.visits,
                quotes: acc.quotes + d.quotes,
                payOpened: acc.payOpened + d.payOpened,
                copied: acc.copied + d.copied,
                paid: acc.paid + d.paid,
            }), { visits: 0, quotes: 0, payOpened: 0, copied: 0, paid: 0 });

            res.status(200).json({ days, totals, series, generatedAt: new Date().toISOString() });
        } catch (error) {
            console.error('Error computing funnel:', error.message);
            res.status(500).json({ error: 'Failed to compute funnel' });
        }
    });

    router.get('/requests', protect, async (req, res) => {
        try {
            // Archived rows are kept forever, so the panel would fill with abandoned and
            // cancelled orders over time. Hidden by default, still reachable with
            // ?includeArchived=1 — they are retained precisely so they can be studied.
            const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
            const rows = await dbAll(
                db,
                includeArchived
                    ? 'SELECT * FROM requests ORDER BY createdAt DESC'
                    // An archived row that holds money is never hidden, whatever the
                    // filter says — that is the one the operator has to act on.
                    : `SELECT * FROM requests
                       WHERE archivedAt IS NULL
                          OR paymentTxId IS NOT NULL
                          OR paymentReceivedSatoshis IS NOT NULL
                       ORDER BY createdAt DESC`
            );
            res.status(200).json(rows);
        } catch (error) {
            res.status(500).json({ error: 'Failed to retrieve requests' });
        }
    });

    // The durable history of one request. Unlike event_log.js — an in-memory ring buffer
    // wiped on restart — this survives, and it is the reason archived rows are worth
    // keeping: the row says what was asked for, this says what happened to it.
    router.get('/requests/:requestId/events', protect, async (req, res) => {
        try {
            const events = await requestEvents.forRequest(db, req.params.requestId);
            res.status(200).json(events);
        } catch (error) {
            res.status(500).json({ error: 'Failed to retrieve request history' });
        }
    });

    /**
     * What is actually registered at BlockCypher, reconciled against the database.
     *
     * The judgement lives in webhook_reconcile.js, shared with the scheduled sweep in
     * cleanup.js so the manual and automatic views can never disagree about what is waste.
     *
     * Read-only. Deleting is a separate, deliberate POST.
     */
    router.get('/webhooks', protect, async (req, res) => {
        try {
            const result = await webhookReconcile.reconcileWebhooks(db, config);
            if (!result.ok) return res.status(502).json({ error: `Could not list webhooks: ${result.reason}` });
            res.status(200).json(result);
        } catch (error) {
            console.error('Error listing webhooks:', error.message);
            res.status(500).json({ error: 'Failed to list webhooks' });
        }
    });

    /**
     * Deletes every hook the reconciliation above calls orphaned. Deliberate and explicit:
     * it never touches a hook a live request still depends on, and it re-derives that
     * judgement here rather than trusting anything the caller sends.
     */
    router.post('/webhooks/prune', protect, async (req, res) => {
        try {
            // An operator asked for this and is waiting on the answer, so there is no
            // per-pass cap — but the rate-limit stop still applies, and `remaining` says
            // plainly how many are left rather than reporting a cleanup that did not land.
            const results = await webhookReconcile.pruneOrphanedWebhooks(db, config, { limit: Infinity });
            if (results.ok === false) return res.status(502).json({ error: `Could not list webhooks: ${results.reason}` });

            console.log(`[Admin] Webhook prune: deleted ${results.deleted}, already gone ${results.alreadyGone}, `
                + `still in use ${results.skipped}, failed ${results.failed}, remaining ${results.remaining}.`);
            res.status(200).json(results);
        } catch (error) {
            console.error('Error pruning webhooks:', error.message);
            res.status(500).json({ error: 'Failed to prune webhooks' });
        }
    });

    // Both payload ceilings, in ON-CHAIN bytes. Either may be sent on its own.
    //
    // The hard ceiling is op_return_creator.js's MAX_ON_CHAIN_PAYLOAD_BYTES: a value above
    // it would be accepted here, quoted to a customer, and then refused by the builder
    // after they had already paid. That is the exact shape of the failure this service
    // exists not to repeat, so it is clamped rather than trusted.
    router.post('/config/limits', protect, (req, res) => {
        const { maxPayloadSize, maxImagePayloadSize } = req.body;

        const updates = [];
        const parse = (value, label) => {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 0) return `${label} must be a non-negative integer number of bytes.`;
            if (n > MAX_ON_CHAIN_PAYLOAD_BYTES) {
                return `${label} cannot exceed ${MAX_ON_CHAIN_PAYLOAD_BYTES}, the builder's own ceiling — anything above it would be quoted and then refused after payment.`;
            }
            return null;
        };

        if (maxPayloadSize !== undefined) {
            const err = parse(maxPayloadSize, 'maxPayloadSize');
            if (err) return res.status(400).json({ error: err });
            updates.push(['max_payload_size', String(Number(maxPayloadSize))]);
        }
        if (maxImagePayloadSize !== undefined) {
            const err = parse(maxImagePayloadSize, 'maxImagePayloadSize');
            if (err) return res.status(400).json({ error: err });
            // 0 is meaningful: it turns image payloads off without a deploy.
            updates.push(['max_image_payload_size', String(Number(maxImagePayloadSize))]);
        }
        if (!updates.length) {
            return res.status(400).json({ error: 'Send maxPayloadSize and/or maxImagePayloadSize.' });
        }

        let pending = updates.length;
        let failed = false;
        for (const [key, value] of updates) {
            db.run('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)', [key, value], (err) => {
                if (err && !failed) {
                    failed = true;
                    console.error(`Error updating ${key}:`, err);
                    return res.status(500).json({ error: 'Failed to update limit' });
                }
                if (--pending === 0 && !failed) {
                    console.log(`[Admin] Payload limits updated: ${updates.map(([k, v]) => `${k}=${v}`).join(', ')}`);
                    res.json({ success: true, updated: Object.fromEntries(updates) });
                }
            });
        }
    });

    router.get('/address-transactions/:address', protect, async (req, res) => {
        const { address } = req.params;
        try {
            const apiUrl = `${config.BLOCKCYPHER_API_BASE}/addrs/${address}/full?token=${config.BLOCKCYPHER_TOKEN}`;
            const response = await axios.get(apiUrl);
            res.status(200).json(response.data);
        } catch (error) {
            console.error(`Error fetching address details for ${address}:`, error.message);
            if (error.response) {
                res.status(error.response.status).json(error.response.data);
            } else {
                res.status(500).json({ error: 'Failed to fetch address transactions' });
            }
        }
    });

    router.post('/fulfill/:requestId', protect, async (req, res) => {
        const { requestId } = req.params;
        try {
            const request = await dbGet(db, "SELECT * FROM requests WHERE id = ?", [requestId]);
            if (!request) {
                return res.status(404).json({ error: 'Request not found.' });
            }
            if (request.opReturnTxId) {
                return res.status(409).json({ error: 'Request has already been broadcast.' });
            }
            if (request.refundTxId) {
                return res.status(409).json({ error: 'Request has already been refunded — cannot fulfil it now.' });
            }
            // A refund in flight is spending the same UTXO. Forcing a fulfilment now
            // would race it, and both would try to spend the customer's payment.
            if (request.status === 'refund_processing') {
                return res.status(409).json({ error: 'A refund is currently in progress for this request. Try again once it settles.' });
            }
            // A held Christmas gift has no recipient yet. Publishing it now would put the
            // giver's message on-chain before anyone claimed it and send the gift itself
            // to the service's own change address. There is no override: it is published
            // when its recipient claims it, and by nothing else.
            //
            // The same goes for the other statuses only a gift has: a payout or a return
            // in flight, or one whose outcome is unknown. Those are settled with the gift
            // endpoints below, never by publishing.
            if (gifts.isGiftOnlyStatus(request.status)) {
                return res.status(409).json({
                    error: request.status === 'gift_held'
                        ? 'This is a held gift. It is published when its recipient claims it, and cannot be fulfilled by hand.'
                        : `This gift is in "${request.status}". Settle it with the gift actions, not by fulfilling it.`,
                });
            }

            // An archived row is one the customer cancelled, or one abandoned unpaid for a
            // week. Publishing it is publishing a message that was withdrawn — and it is
            // reachable, because a payment can still arrive at an archived address and
            // cleanup records it (recordUnexpectedPayment) without changing `status`.
            //
            // Not forbidden: delivering what a late payer paid for is sometimes exactly
            // right. But it must be a decision somebody makes on purpose, so it needs
            // saying twice. This is also what keeps the automatic machinery out of it —
            // once a forced attempt fails, the row becomes an ordinary retry candidate for
            // reconcile.js, which is how a withdrawn message could otherwise get published
            // by a scheduled job with no human in the loop at all.
            const { confirmArchived } = req.body || {};
            if (request.archivedAt && confirmArchived !== true) {
                return res.status(409).json({
                    error: request.archivedReason === 'cancelled_by_customer'
                        ? 'This request was CANCELLED by the customer. Publishing it now would put a withdrawn message on-chain. Re-send with confirmArchived to override.'
                        : 'This request was archived as abandoned. Re-send with confirmArchived to override.',
                    archivedAt: request.archivedAt,
                    archivedReason: request.archivedReason,
                    needsConfirmation: 'confirmArchived',
                });
            }
            if (request.archivedAt) {
                console.warn(`[Admin] Forcing fulfilment of ARCHIVED request ${requestId} (${request.archivedReason}) — operator confirmed.`);
                requestEvents.record(db, requestId, requestEvents.KINDS.FULFIL_ATTEMPT,
                    `operator forced fulfilment of an archived request (${request.archivedReason})`);
            }

            // Claim the request so the automatic path cannot pick it up concurrently.
            // The operator is deliberately forcing this, so any non-final status is
            // allowed, but the claim itself is still conditional.
            const claim = await dbRun(
                db,
                `UPDATE requests SET status = 'processing_op_return', lastAttemptAt = ?
                 WHERE id = ? AND opReturnTxId IS NULL AND refundTxId IS NULL
                   AND status NOT IN ('refund_processing', 'refunded')
                   AND substr(status, 1, 5) != 'gift_'`,
                [new Date().toISOString(), requestId]
            );
            if (claim.changes === 0) {
                return res.status(409).json({ error: 'Could not claim the request — its state changed. Refresh and retry.' });
            }

            // Route through the shared service so status, failureReason and attempt
            // accounting are recorded identically to the automatic path. The lock is
            // skipped because we just claimed it above, and auto-refund is off so a
            // manual attempt never silently moves the customer's money.
            const result = await fulfillRequest({ ...request, status: 'processing_op_return' }, db, rootNode, config, {
                acquireLock: false,
                autoRefund: false,
            });

            if (result.success) {
                res.status(200).json({ success: true, txId: result.opReturnTxId });
            } else {
                res.status(500).json({ error: result.error || 'Failed to create OP_RETURN transaction.' });
            }
        } catch (error) {
            console.error(`Manual fulfillment failed for ${requestId}:`, error);
            res.status(500).json({ error: 'An error occurred during manual fulfillment.' });
        }
    });

    /**
     * POST /api/admin/requests/:requestId/visibility  { hidden: true|false }
     *
     * Takes a message off the public wall, or puts it back.
     *
     * Writes `hiddenByAdmin` and never touches `isPublic`: the customer's choice is theirs,
     * and keeping the two separate means un-hiding restores what they actually asked for
     * instead of guessing. A message the customer never opted in to cannot be "shown" here.
     *
     * The message stays on-chain regardless — that is what they paid for and it is not
     * ours to remove. This governs one thing: whether satwire.io repeats it.
     */
    router.post('/requests/:requestId/visibility', protect, async (req, res) => {
        const { requestId } = req.params;
        const { hidden } = req.body || {};

        try {
            if (typeof hidden !== 'boolean') {
                return res.status(400).json({ error: 'hidden must be true or false.' });
            }

            const row = await dbGet(
                db,
                'SELECT id, status, isPublic, hiddenByAdmin FROM requests WHERE id = ?',
                [requestId]
            );
            if (!row) {
                return res.status(404).json({ error: 'Request not found.' });
            }
            if (!row.isPublic) {
                return res.status(409).json({ error: 'This customer did not choose to show this message, so it is not on the wall.' });
            }

            // Conditional UPDATE as the write, per the house pattern: idempotent, and
            // immune to the row changing between the read above and this statement.
            const flip = await dbRun(
                db,
                'UPDATE requests SET hiddenByAdmin = ? WHERE id = ? AND isPublic = 1',
                [hidden ? 1 : 0, requestId]
            );
            if (flip.changes === 0) {
                return res.status(409).json({ error: 'Could not update — the request changed. Refresh and retry.' });
            }

            // Moderation must be visible immediately, so this is the one caller that
            // cannot wait out the wall's 10-second cache.
            wall.invalidate();

            requestEvents.record(
                db, requestId,
                hidden ? requestEvents.KINDS.WALL_HIDDEN : requestEvents.KINDS.WALL_SHOWN,
                hidden ? 'hidden from the public wall by the operator' : 'restored to the public wall by the operator'
            );
            console.log(`[Admin] Wall visibility for ${requestId}: ${hidden ? 'hidden' : 'shown'}.`);

            res.status(200).json({ success: true, requestId, hiddenByAdmin: hidden });
        } catch (error) {
            console.error(`Failed to set wall visibility for ${requestId}:`, error.message);
            res.status(500).json({ error: 'Failed to update visibility.' });
        }
    });

    // Mark a customer's message as dealt with: it leaves the warnings panel, the text
    // and the FEEDBACK_ANSWERED event stay on the row. Nothing about the order's money
    // changes here — this endpoint touches one timestamp and nothing else.
    router.post('/requests/:requestId/feedback/ack', protect, async (req, res) => {
        const { requestId } = req.params;

        try {
            const row = await dbGet(
                db,
                'SELECT id, userFeedback, userFeedbackAckAt FROM requests WHERE id = ?',
                [requestId]
            );
            if (!row) {
                return res.status(404).json({ error: 'Request not found.' });
            }
            if (!row.userFeedback) {
                return res.status(409).json({ error: 'This customer never left a message.' });
            }
            if (row.userFeedbackAckAt) {
                // Already done is success, not an error: two clicks on a slow panel, or a
                // retry, must not turn into a failure the operator has to interpret.
                return res.status(200).json({ success: true, requestId, acknowledgedAt: row.userFeedbackAckAt });
            }

            const acknowledgedAt = new Date().toISOString();
            // Conditional UPDATE, per the house pattern: the first click wins and a second
            // one changes nothing, so the recorded time is when it was actually handled.
            const ack = await dbRun(
                db,
                'UPDATE requests SET userFeedbackAckAt = ? WHERE id = ? AND userFeedbackAckAt IS NULL',
                [acknowledgedAt, requestId]
            );
            if (ack.changes === 0) {
                const now = await dbGet(db, 'SELECT userFeedbackAckAt FROM requests WHERE id = ?', [requestId]);
                return res.status(200).json({ success: true, requestId, acknowledgedAt: now && now.userFeedbackAckAt });
            }

            requestEvents.record(
                db, requestId, requestEvents.KINDS.FEEDBACK_ANSWERED,
                'customer message marked as dealt with by the operator'
            );
            console.log(`[Admin] Customer message on ${requestId} marked as answered.`);

            res.status(200).json({ success: true, requestId, acknowledgedAt });
        } catch (error) {
            console.error(`Failed to acknowledge feedback for ${requestId}:`, error.message);
            res.status(500).json({ error: 'Failed to update the message.' });
        }
    });

    // Mark an order as the operator's own (or a relative's), so it can be left out of
    // anything that claims to measure the business. Bookkeeping only: it moves no money,
    // changes no status, and is reversible.
    router.post('/requests/:requestId/own', protect, async (req, res) => {
        const { requestId } = req.params;
        const { own } = req.body || {};

        try {
            if (typeof own !== 'boolean') {
                return res.status(400).json({ error: 'own must be true or false.' });
            }

            const row = await dbGet(db, 'SELECT id FROM requests WHERE id = ?', [requestId]);
            if (!row) {
                return res.status(404).json({ error: 'Request not found.' });
            }

            await dbRun(db, 'UPDATE requests SET operatorOwn = ? WHERE id = ?', [own ? 1 : 0, requestId]);
            console.log(`[Admin] Request ${requestId} marked as ${own ? "the operator's own" : 'a customer order'}.`);

            res.status(200).json({ success: true, requestId, operatorOwn: own });
        } catch (error) {
            console.error(`Failed to set operatorOwn for ${requestId}:`, error.message);
            res.status(500).json({ error: 'Failed to update the order.' });
        }
    });

    router.post('/refund/:requestId', protect, async (req, res) => {
        const { requestId } = req.params;
        try {
            const request = await dbGet(db, "SELECT * FROM requests WHERE id = ?", [requestId]);
            if (!request) {
                return res.status(404).json({ error: 'Request not found.' });
            }

            // A held Christmas gift is not a failed order, and its payer's address is not
            // where it goes back to: the giver takes it back themselves, to an address
            // they choose. Refused before anything is written — the Lightning branch
            // below would otherwise store a refund address on a row that has no refund.
            //
            // Likewise for every other gift-only status, and for a gift that has been
            // claimed: refund.js refuses those itself (gift_not_refundable_…), and this
            // answers first so nothing is written on the way to that refusal.
            if (gifts.isGiftOnlyStatus(request.status)) {
                return res.status(409).json({
                    error: request.status === 'gift_held'
                        ? 'This is a held gift. It is returned when its giver takes it back, and cannot be refunded by hand.'
                        : `This gift is in "${request.status}". Settle it with the gift actions, not by refunding it.`,
                });
            }
            if (gifts.isGiftRow(request) && !GIFT_REFUNDABLE_STATUSES.includes(request.status)) {
                return res.status(409).json({ error: 'This gift has been claimed. It cannot be refunded to its payer; release it or settle it with the gift actions.' });
            }

            // The last attempt to pay this refund may have gone through: phoenixd could
            // not say. Paying again is the operator's call, and it needs saying twice.
            if (lightning.isLightningRow(request)
                && /^ln_refund_outcome_unknown/.test(request.refundFailureReason || '')
                && (req.body || {}).confirmUnknownOutcome !== true) {
                return res.status(409).json({
                    error: 'The last refund attempt for this order has an UNKNOWN outcome — it may already have been paid. '
                        + "Check phoenixd's outgoing payments first. Re-send with confirmUnknownOutcome to pay again anyway.",
                    needsConfirmation: 'confirmUnknownOutcome',
                });
            }

            // A Lightning order is refunded to a Lightning address. The operator may supply
            // one (a customer who wrote in by email, say), and it replaces the customer's
            // only under the same guards the customer's own form has.
            const { lightningAddress } = req.body || {};
            if (lightning.isLightningRow(request) && lightningAddress !== undefined) {
                const normalized = lightning.normalizeLightningAddress(lightningAddress);
                if (!normalized.ok) return res.status(400).json({ error: normalized.error });
                const write = await dbRun(
                    db,
                    `UPDATE requests SET lnRefundAddress = ?
                     WHERE id = ? AND opReturnTxId IS NULL AND refundTxId IS NULL AND status != 'refund_processing'`,
                    [normalized.address, requestId]
                );
                if (write.changes !== 1) return res.status(409).json({ error: 'The request changed state. Refresh and retry.' });
                requestEvents.record(db, requestId, requestEvents.KINDS.LIGHTNING_REFUND_ADDRESS, `${normalized.address} (set by the operator)`);
                request.lnRefundAddress = normalized.address;
            }

            // An operator may refund from a wider set of statuses than the automatic
            // path allows — in particular an underpaid request, which holds real money
            // but never reaches a failed state by itself.
            const result = await attemptRefund(request, db, rootNode, config, {
                allowStatuses: OPERATOR_REFUNDABLE_STATUSES,
            });
            if (result.ok) {
                res.status(200).json({ success: true, refundTxId: result.refundTxId, amount: result.amount });
            } else {
                res.status(400).json({ error: result.reason });
            }
        } catch (error) {
            console.error(`Manual refund failed for ${requestId}:`, error);
            res.status(500).json({ error: 'An error occurred during the refund.' });
        }
    });

    // --- Christmas gifts: the operator's way out of the states nothing automatic leaves ---
    //
    // A Lightning payout or a return whose outcome phoenixd (or the network) could not
    // report is never retried and never reverted by itself — either could pay a gift
    // twice. The operator looks, and says which it was. See gift_claims.js.
    const giftAnswer = (res, result) => {
        if (result.ok) {
            const { ok, ...body } = result;
            return res.status(200).json({ success: true, ...body });
        }
        const body = { error: result.error, code: result.code };
        if (result.needsConfirmation) body.needsConfirmation = result.needsConfirmation;
        return res.status(result.status || 400).json(body);
    };

    /**
     * GET /api/admin/gifts — every gift order that has been paid for in any part, newest
     * first, with what the operator has to do about it. Never a claim code and never an
     * order link: those are in the print view below, one gift at a time.
     */
    router.get('/gifts', protect, async (req, res) => {
        try {
            const rows = await dbAll(
                db,
                `SELECT g.*, r.status AS requestStatus, r.message AS requestMessage, r.paymentMethod AS requestPaymentMethod,
                        r.paymentTxId, r.paymentReceivedSatoshis, r.requiredAmountSatoshis, r.opReturnTxId, r.refundTxId,
                        r.archivedAt, r.failureReason, r.feeRate
                 FROM gifts g JOIN requests r ON r.id = g.requestId
                 WHERE r.paymentTxId IS NOT NULL OR g.cardPaidAt IS NOT NULL
                 ORDER BY g.createdAt DESC LIMIT 500`
            );
            res.json(rows.map((g) => {
                const request = {
                    id: g.requestId, status: g.requestStatus, archivedAt: g.archivedAt, paymentTxId: g.paymentTxId,
                    paymentReceivedSatoshis: g.paymentReceivedSatoshis, requiredAmountSatoshis: g.requiredAmountSatoshis,
                };
                const printable = gifts.isPrintable(g, request);
                return {
                    requestId: g.requestId,
                    state: gifts.giftState(g, request),
                    requestStatus: g.requestStatus,
                    createdAt: g.createdAt,
                    cardOption: g.cardOption,
                    motif: g.motif,
                    lang: g.lang,
                    message: g.requestMessage,
                    giftSats: g.giftSats,
                    paymentMethod: g.requestPaymentMethod || 'onchain',
                    cardPayment: g.cardPayment,
                    cardPaid: !!g.cardPaidAt,
                    cardEurCents: g.cardEurCents + g.shippingEurCents,
                    heldAt: g.heldAt,
                    redeemableFrom: g.redeemableFrom,
                    expiresAt: g.expiresAt,
                    locked: !!g.lockedAt,
                    claimedAt: g.claimedAt,
                    claimMethod: g.claimMethod,
                    returnedAt: g.returnedAt,
                    payoutFailure: g.payoutFailure,
                    failureReason: g.failureReason,
                    opReturnTxId: g.opReturnTxId,
                    refundTxId: g.refundTxId,
                    printable,
                    postedAt: g.postedAt,
                    // The one thing on this list that is a job: a posted card, both parts
                    // paid, not yet in the post.
                    toPost: g.cardOption === 'A' && printable && !g.postedAt,
                    shipping: g.cardOption === 'A' && !g.shipRedactedAt ? {
                        name: g.shipName, line1: g.shipLine1, line2: g.shipLine2,
                        postcode: g.shipPostcode, city: g.shipCity, country: g.shipCountry,
                    } : null,
                };
            }));
        } catch (error) {
            console.error('Error listing gifts:', error);
            res.status(500).json({ error: 'Could not list the gifts.' });
        }
    });

    /**
     * GET /api/admin/gifts/:requestId/print — what the operator prints for a card: the
     * message, the motif, the claim link and its QR code, and where to post it. Only while
     * the gift can be redeemed; a card printed for a gift that is gone would be a lie.
     */
    router.get('/gifts/:requestId/print', protect, async (req, res) => {
        try {
            if (!config.CHRISTMAS_CONFIGURED) return res.status(409).json({ error: 'GIFT_CODE_SECRET is not configured: no code can be derived.' });
            const found = await giftClaims.loadByRequestId(db, req.params.requestId);
            if (!found) return res.status(404).json({ error: 'Gift not found.' });
            if (!gifts.isPrintable(found.gift, found.request)) {
                return res.status(409).json({ error: 'This gift cannot be printed: it is not fully paid, or it has been redeemed or taken back.' });
            }
            const view = gifts.printView(found.gift, found.request, config);
            const g = found.gift;
            res.setHeader('Cache-Control', 'no-store');
            res.json({
                ...view,
                requestId: found.request.id,
                qrSvg: qr.toSvg(view.claimUrl, { ecc: 'Q' }),
                postedAt: g.postedAt,
                shipping: g.cardOption === 'A' && !g.shipRedactedAt ? {
                    name: g.shipName, line1: g.shipLine1, line2: g.shipLine2,
                    postcode: g.shipPostcode, city: g.shipCity, country: g.shipCountry,
                } : null,
            });
        } catch (error) {
            console.error('Error building gift print view:', error.message);
            res.status(500).json({ error: 'Could not load the card.' });
        }
    });

    /**
     * POST /api/admin/gifts/:requestId/posted  { posted: true|false }
     *
     * The operator put the card in the post — or marks that as a mistake. Only a posted
     * card (option A), and only once both parts are paid: a card must not go out for a
     * gift that is not there.
     */
    router.post('/gifts/:requestId/posted', protect, async (req, res) => {
        try {
            const posted = (req.body || {}).posted;
            if (posted !== true && posted !== false) return res.status(400).json({ error: 'posted must be true or false.' });
            const found = await giftClaims.loadByRequestId(db, req.params.requestId);
            if (!found) return res.status(404).json({ error: 'Gift not found.' });
            const { gift, request } = found;
            if (gift.cardOption !== 'A') return res.status(409).json({ error: 'This card is printed by its giver; there is nothing to post.' });
            if (!posted) {
                // Not once the address has been cleared: there is nothing left to post it to,
                // and an un-posted card would sit on the to-do list for ever.
                const undone = await dbRun(db, 'UPDATE gifts SET postedAt = NULL WHERE id = ? AND postedAt IS NOT NULL AND shipRedactedAt IS NULL', [gift.id]);
                if (undone.changes === 1) requestEvents.record(db, request.id, requestEvents.KINDS.GIFT_POSTED, 'operator: NOT posted after all');
                const now = await dbGet(db, 'SELECT postedAt FROM gifts WHERE id = ?', [gift.id]);
                return res.json({ success: true, postedAt: now ? now.postedAt : null });
            }
            const now = new Date().toISOString();
            const write = await dbRun(
                db,
                `UPDATE gifts SET postedAt = ?
                 WHERE id = ? AND cardOption = 'A' AND postedAt IS NULL AND cardPaidAt IS NOT NULL AND heldAt IS NOT NULL`,
                [now, gift.id]
            );
            if (write.changes !== 1) {
                const fresh = await dbGet(db, 'SELECT postedAt FROM gifts WHERE id = ?', [gift.id]);
                if (fresh && fresh.postedAt) return res.json({ success: true, postedAt: fresh.postedAt });
                return res.status(409).json({ error: 'This card cannot be marked as posted: the gift or the card is not paid for yet.' });
            }
            requestEvents.record(db, request.id, requestEvents.KINDS.GIFT_POSTED, 'operator: card posted');
            return res.json({ success: true, postedAt: now });
        } catch (error) {
            console.error('Error marking gift as posted:', error.message);
            res.status(500).json({ error: 'Could not mark the card as posted.' });
        }
    });

    /** POST /api/admin/gifts/:requestId/resolve-payout  { outcome: 'paid'|'not_paid', paymentHash? } */
    router.post('/gifts/:requestId/resolve-payout', protect, async (req, res) => {
        try {
            giftAnswer(res, await giftClaims.resolvePayout(db, rootNode, config, req.params.requestId, req.body || {}));
        } catch (error) {
            console.error(`Gift payout resolution failed for ${req.params.requestId}:`, error);
            res.status(500).json({ error: 'Could not settle the payout.' });
        }
    });

    /** POST /api/admin/gifts/:requestId/resolve-return  { outcome: 'returned'|'not_returned', reference?, force? } */
    router.post('/gifts/:requestId/resolve-return', protect, async (req, res) => {
        try {
            giftAnswer(res, await giftClaims.resolveReturn(db, config, req.params.requestId, req.body || {}));
        } catch (error) {
            console.error(`Gift return resolution failed for ${req.params.requestId}:`, error);
            res.status(500).json({ error: 'Could not settle the return.' });
        }
    });

    /** POST /api/admin/gifts/:requestId/release — a failed on-chain claim goes back on hold. */
    router.post('/gifts/:requestId/release', protect, async (req, res) => {
        try {
            giftAnswer(res, await giftClaims.releaseFailedClaim(db, req.params.requestId));
        } catch (error) {
            console.error(`Gift release failed for ${req.params.requestId}:`, error);
            res.status(500).json({ error: 'Could not release the gift.' });
        }
    });

    /**
     * POST /api/admin/requests/:requestId/resolve-pending  { outcome: 'published'|'dropped', force? }
     *
     * The way out of `treasury_tx_unresolved`: a Lightning order whose signed treasury
     * transaction may or may not be on chain, which nothing automatic will touch. The
     * operator looks it up and says which; this checks the chain again and refuses an
     * answer the chain contradicts unless `force` says the operator knows better.
     *
     *   published  the order is recorded as delivered with that transaction.
     *   dropped    the record is cleared; the order is an ordinary failure again — the
     *              reconcile pass may republish it, or the customer is offered a refund.
     */
    router.post('/requests/:requestId/resolve-pending', protect, async (req, res) => {
        const { requestId } = req.params;
        const { outcome, force } = req.body || {};
        try {
            if (outcome !== 'published' && outcome !== 'dropped') {
                return res.status(400).json({ error: "outcome must be 'published' or 'dropped'." });
            }
            const row = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
            if (!row || !lightning.isLightningRow(row)) return res.status(404).json({ error: 'Lightning request not found.' });
            if (!row.pendingTxId || row.opReturnTxId || row.refundTxId) {
                return res.status(409).json({ error: 'This order has no unresolved treasury transaction.' });
            }
            if (row.status === 'processing_op_return' || row.status === 'refund_processing') {
                return res.status(409).json({ error: 'This order is being worked on right now. Try again in a minute.' });
            }

            // The same question every automatic retry asks (chainProviders.signedTxFate).
            // "published" needs it to exist; "dropped" needs it provably dead — an input
            // spent by a different, confirmed transaction. Anything else needs `force`.
            const fate = await chainProviders.signedTxFate(row.pendingTxHex, config);
            const contradicts = outcome === 'published' ? fate.state !== 'exists' : fate.state !== 'dead';
            if (contradicts && force !== true) {
                return res.status(409).json({
                    error: outcome === 'published'
                        ? `${row.pendingTxId} is not on chain as far as the explorers can tell (${fate.state}${fate.reason ? `: ${fate.reason}` : ''}). Send force:true if you have seen it yourself.`
                        : fate.state === 'exists'
                            ? `${row.pendingTxId} IS out there${fate.confirmed ? ' and confirmed' : ''}. It was published — record it as published instead.`
                            : `${row.pendingTxId} is not provably gone: none of its inputs is spent by a confirmed conflict yet. Send force:true if you are sure it can never confirm.`,
                    fate,
                    needsConfirmation: 'force',
                });
            }

            if (outcome === 'published') {
                const write = await dbRun(
                    db,
                    `UPDATE requests SET status = 'op_return_broadcasted', opReturnTxId = pendingTxId, opReturnTxHex = pendingTxHex,
                         changePath = ?, pendingTxId = NULL, pendingTxHex = NULL, failureReason = NULL
                     WHERE id = ? AND pendingTxId = ? AND opReturnTxId IS NULL AND refundTxId IS NULL
                       AND status NOT IN ('processing_op_return', 'refund_processing')`,
                    [treasury.TREASURY_PATH, requestId, row.pendingTxId]
                );
                if (write.changes !== 1) return res.status(409).json({ error: 'The order changed state. Refresh and retry.' });
                // The ledger learns what an unconfirmed one spent, as for any broadcast.
                if (fate.state === 'exists' && !fate.confirmed) {
                    treasury.noteBroadcast(row.pendingTxHex, treasury.getTreasuryAddress(rootNode, config.NETWORK), config.NETWORK);
                }
                requestEvents.record(db, requestId, requestEvents.KINDS.PUBLISHED, `operator confirmed ${row.pendingTxId} is on chain${contradicts ? ' (forced)' : ''}`);
                notifier.notifyDelivered({ requestId, message: row.message, payloadKind: row.payloadKind, opReturnTxId: row.pendingTxId, paymentMethod: row.paymentMethod }, config);
            } else {
                const write = await dbRun(
                    db,
                    `UPDATE requests SET pendingTxId = NULL, pendingTxHex = NULL, status = 'op_return_failed',
                         failureReason = ?
                     WHERE id = ? AND pendingTxId = ? AND opReturnTxId IS NULL AND refundTxId IS NULL
                       AND status NOT IN ('processing_op_return', 'refund_processing')`,
                    [`treasury_tx_dropped: the operator confirmed ${row.pendingTxId} is not on chain${contradicts ? ' (forced)' : ''}`, requestId, row.pendingTxId]
                );
                if (write.changes !== 1) return res.status(409).json({ error: 'The order changed state. Refresh and retry.' });
                requestEvents.record(db, requestId, requestEvents.KINDS.FULFIL_FAILED, `operator confirmed ${row.pendingTxId} is not on chain; record cleared${contradicts ? ' (forced)' : ''}`);
            }
            // This process may still hold the same bytes from an attempt whose answer was
            // lost. Once the operator has settled them, a retry must never re-send them.
            treasury.forgetAttempt(requestId);
            lightning.invalidateTreasuryCache();
            console.log(`[Admin] Resolved the pending treasury transaction of ${requestId} as ${outcome}${contradicts ? ' (forced)' : ''}.`);
            res.status(200).json({ success: true, outcome });
        } catch (error) {
            console.error(`Resolving ${requestId} failed:`, error.message);
            res.status(500).json({ error: 'Failed to resolve.' });
        }
    });

    /**
     * GET /api/admin/lightning — the phoenixd node and what the treasury owes.
     *
     * Read-only. `balanceSat` is spendable Lightning income; `feeCreditSat` is money
     * phoenixd holds towards future liquidity fees, which cannot be withdrawn. The
     * treasury figures are the ones intake decides with (lightning.canFund).
     */
    router.get('/lightning', protect, async (req, res) => {
        try {
            if (!config.LIGHTNING_CONFIGURED) return res.status(200).json({ enabled: false, configured: false });
            const [info, balance, spendable, reserved, offered] = await Promise.all([
                lightning.getInfo(config),
                lightning.getBalance(config),
                lightning.treasurySpendable(rootNode, config),
                lightning.treasuryReserved(db, config),
                lightning.isOfferedNow(db, rootNode, config),
            ]);
            const channels = info.ok ? (info.info.channels || []) : [];
            res.status(200).json({
                configured: true,
                // false when LIGHTNING_ENABLED=false: taking no new Lightning orders, while
                // still receiving payments on invoices already issued and paying refunds.
                enabled: !!config.LIGHTNING_ENABLED,
                // Whether the homepage is offering it right now (phoenixd up, treasury room).
                offered,
                reachable: info.ok && balance.ok,
                error: info.ok ? (balance.ok ? null : balance.reason) : info.reason,
                nodeId: info.ok ? info.info.nodeId : null,
                channels: channels.map((c) => ({
                    state: c.state, balanceSat: c.balanceSat, inboundLiquiditySat: c.inboundLiquiditySat, capacitySat: c.capacitySat,
                })),
                balanceSat: balance.ok ? balance.balanceSat : null,
                feeCreditSat: balance.ok ? balance.feeCreditSat : null,
                treasury: {
                    address: treasury.getTreasuryAddress(rootNode, config.NETWORK),
                    spendableSat: spendable.ok ? spendable.spendable : null,
                    reservedSat: reserved,
                    marginSat: config.LN_TREASURY_MARGIN_SATS,
                },
            });
        } catch (error) {
            console.error('Error reading Lightning status:', error.message);
            res.status(500).json({ error: 'Failed to read Lightning status' });
        }
    });

    /**
     * POST /api/admin/lightning/sweep  { amountSat, feerateSatByte }
     *
     * Moves Lightning income on-chain into the treasury, which is what pays for every
     * Lightning order. The destination is NOT a parameter: it is always the treasury
     * address derived here, so this endpoint cannot send money anywhere else even with the
     * admin password.
     *
     * A splice-out costs a mining fee each time, so it is a deliberate button rather than
     * a timer. Sweeping also frees inbound liquidity for the next payments.
     */
    router.post('/lightning/sweep', protect, async (req, res) => {
        try {
            if (!config.LIGHTNING_CONFIGURED) return res.status(404).json({ error: 'Lightning is not configured.' });
            const amountSat = Number((req.body || {}).amountSat);
            const feerateSatByte = Number((req.body || {}).feerateSatByte);
            if (!Number.isInteger(amountSat) || amountSat < 10_000) {
                return res.status(400).json({ error: 'amountSat must be a whole number of at least 10,000 sats.' });
            }
            if (!Number.isInteger(feerateSatByte) || feerateSatByte < 1 || feerateSatByte > 100) {
                return res.status(400).json({ error: 'feerateSatByte must be a whole number between 1 and 100.' });
            }
            const balance = await lightning.getBalance(config);
            if (!balance.ok) return res.status(502).json({ error: `Could not read the Lightning balance: ${balance.reason}` });
            if (amountSat > balance.balanceSat) {
                return res.status(400).json({ error: `Only ${balance.balanceSat} sats are available on Lightning.` });
            }
            const address = treasury.getTreasuryAddress(rootNode, config.NETWORK);
            const sent = await lightning.sendToAddress(config, { address, amountSat, feerateSatByte });
            if (!sent.ok) return res.status(502).json({ error: `phoenixd refused the sweep: ${sent.reason}` });
            lightning.invalidateTreasuryCache();
            console.log(`[Admin] Swept ${amountSat} sats from Lightning to the treasury ${address}: ${sent.txId}`);
            res.status(200).json({ success: true, txId: sent.txId, address, amountSat });
        } catch (error) {
            console.error('Lightning sweep failed:', error.message);
            res.status(500).json({ error: 'The sweep failed.' });
        }
    });

    router.delete('/requests/:requestId', protect, async (req, res) => {
        const { requestId } = req.params;
        console.log(`Admin deleting request: ${requestId}`);
        try {
            const result = await deleteRequest(requestId, db, config);
            if (!result.success) {
                return res.status(404).json({ error: result.error || 'Request not found' });
            }
            res.status(200).json({ success: true, message: 'Request deleted successfully' });
        } catch (error) {
            console.error(`Error deleting request ${requestId}:`, error);
            res.status(500).json({ error: 'Failed to delete request' });
        }
    });

    return router;
}

module.exports = createAdminRouter;