// backend/src/gift_claims.js
//
// SatWire Christmas, the second half of a gift's life: it is CLAIMED by its recipient, or
// LOCKED and TAKEN BACK by its giver. gifts.js covers everything up to "held".
//
// A held gift is real money with nowhere to go yet. This file is the only place that gives
// it a destination, and every way out starts with ONE conditional UPDATE that only a row
// still in 'gift_held' can pass. Whoever loses that race writes nothing and pays nothing.
//
//   THE RECIPIENT CLAIMS
//     on-chain    the row is given its recipient address and moved to 'payment_confirmed'.
//                 From there it is an ordinary paid order: request_service.js publishes
//                 it, and the transaction that carries the message pays the gift
//                 (op_return_creator.js for an on-chain payment, the treasury for a
//                 Lightning one). No new transaction builder.
//     Lightning   'gift_paying' → phoenixd pays the recipient → the row's amountToSend is
//                 set to 0 and it moves to 'payment_confirmed', so the message is published
//                 by the same machinery, with no recipient output.
//
//   THE GIVER TAKES IT BACK   (the way it was paid, and exactly the gift)
//     on-chain    'gift_returning' → a transaction pays the gift to the address the giver
//                 names; the rest is the service's change → 'refunded'.
//     Lightning   'gift_returning' → phoenixd pays the gift back → 'refunded'.
//     No message is published on a pull-back.
//
// RULES THIS FILE KEEPS
//
//   - A gift is paid at most once. The conditional UPDATE is the lock, and every lock
//     also requires gifts.payoutRef IS NULL: once a Lightning payout has left our node,
//     no claim and no pull-back can start, whatever the status says.
//   - A Lightning payment whose outcome phoenixd could not report is NEVER retried and
//     NEVER reverted. It goes to 'gift_payout_unknown' / 'gift_return_unknown' and a
//     human settles it (routes/admin.js). Reverting it to 'gift_held' is how a gift gets
//     paid twice: once by the payment that did go through, once by the next claim.
//   - The same for an on-chain return whose broadcast might have landed. An on-chain
//     transaction cannot pay twice by itself — it spends the one UTXO — but a held row
//     can still be claimed over LIGHTNING, which would.
//   - A definite failure, where nothing left our node and no host took a transaction,
//     puts the gift back on hold so it can be claimed or taken back again.
//   - Fees never reduce the gift. The reserve the giver paid covers them (gift_pricing.js).
//   - A recipient address is one of the five standard types. The price covers an output
//     of at most 43 vBytes; a future witness version could be larger.

const bitcoin = require('bitcoinjs-lib');
const appConfig = require('./config');
const chainProviders = require('./chain_providers');
const txSizing = require('./tx_sizing');
const lightning = require('./lightning');
const gifts = require('./gifts');
const giftPricing = require('./gift_pricing');
const events = require('./request_events');
const notifier = require('./notifier');
const { dbGet, dbRun } = require('./db_utils');
const { fulfillRequest } = require('./request_service');
const { isNoRefundReason } = require('./failure_reasons');

const ONCHAIN = 'onchain';
const LIGHTNING = 'lightning';

function refuse(status, code, error) {
    return { ok: false, status, code, error };
}

// --- Destinations -------------------------------------------------------------------

/**
 * The output script for a recipient address — only if it is one of the five standard
 * types (P2PKH, P2SH, P2WPKH, P2WSH, P2TR).
 *
 * bitcoinjs also decodes future witness versions, whose programs can be up to 40 bytes:
 * an output of 51 vBytes that the reserve was never priced for, and that some nodes will
 * not relay. Recognised by the script's own shape, never by the address prefix.
 */
function standardRecipientScript(address, network) {
    if (typeof address !== 'string') return null;
    let script;
    try {
        script = bitcoin.address.toOutputScript(address.trim(), network);
    } catch {
        return null;
    }
    const n = script.length;
    const p2pkh = n === 25 && script[0] === 0x76 && script[1] === 0xa9 && script[2] === 0x14 && script[23] === 0x88 && script[24] === 0xac;
    const p2sh = n === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87;
    const p2wpkh = n === 22 && script[0] === 0x00 && script[1] === 0x14;
    const p2wsh = n === 34 && script[0] === 0x00 && script[1] === 0x20;
    const p2tr = n === 34 && script[0] === 0x51 && script[1] === 0x20;
    if (!(p2pkh || p2sh || p2wpkh || p2wsh || p2tr)) return null;
    if (txSizing.outputVBytes(script) > giftPricing.worstRecipientVBytes()) return null;
    return script;
}

const INVOICE_RE = /^lnbc[0-9a-z]{50,4000}$/;

/**
 * Sorts what somebody typed or pasted into a Lightning address or a BOLT11 invoice.
 * Syntax only; checkLightningDestination does the checks that need the network.
 */
function parseLightningDestination(input) {
    if (typeof input !== 'string') return { ok: false, error: 'A Lightning address or invoice is required.' };
    const text = input.trim().replace(/^lightning:/i, '');
    if (!text) return { ok: false, error: 'A Lightning address or invoice is required.' };
    if (/^ln/i.test(text) && !text.includes('@')) {
        const invoice = text.toLowerCase();
        if (!INVOICE_RE.test(invoice)) {
            return { ok: false, error: 'That does not look like a Lightning invoice for the Bitcoin network.' };
        }
        return { ok: true, kind: 'invoice', value: invoice };
    }
    const normalized = lightning.normalizeLightningAddress(text);
    if (!normalized.ok) {
        return { ok: false, error: 'That is neither a Lightning address (name@wallet.com) nor a Lightning invoice.' };
    }
    return { ok: true, kind: 'address', value: normalized.address };
}

// How close to its expiry an invoice may be when we start paying it.
const INVOICE_EXPIRY_MARGIN_MS = 60 * 1000;

/**
 * Everything about a Lightning destination that must be true BEFORE the gift is locked:
 * an address whose host is public, or an invoice for exactly the gift, on mainnet, not
 * about to expire. An invoice for any other amount is refused rather than adjusted —
 * paying less would short the recipient and paying more is not ours to decide.
 */
async function checkLightningDestination(config, destination, giftSats) {
    if (destination.kind === 'address') {
        const host = await lightning.checkAddressHost(destination.value);
        if (!host.ok) return { ok: false, error: `We cannot pay that Lightning address: ${host.reason}.` };
        return { ok: true };
    }
    const decoded = await lightning.decodeInvoice(config, destination.value);
    if (!decoded.ok) {
        return decoded.invalid
            ? { ok: false, error: 'That Lightning invoice could not be read.' }
            : { ok: false, unavailable: true, error: 'Lightning is not available right now.' };
    }
    if (decoded.chain !== 'mainnet') return { ok: false, error: 'That invoice is not for the Bitcoin main network.' };
    if (decoded.amountMsat === null) {
        return { ok: false, error: `That invoice has no amount. Create one for exactly ${giftSats} sats.` };
    }
    if (decoded.amountMsat !== giftSats * 1000) {
        return { ok: false, error: `That invoice is for ${Math.floor(decoded.amountMsat / 1000)} sats. Create one for exactly ${giftSats} sats.` };
    }
    if (!decoded.expiresAtMs || decoded.expiresAtMs < Date.now() + INVOICE_EXPIRY_MARGIN_MS) {
        return { ok: false, error: 'That invoice has expired or is about to. Create a new one.' };
    }
    return { ok: true, paymentHash: decoded.paymentHash };
}

let balanceCache = null; // { at, balanceSat }
const BALANCE_CACHE_MS = 15 * 1000;

/**
 * Whether phoenixd can pay `giftSats` out right now, fee included. A gift paid ON-CHAIN
 * put nothing into phoenixd, so this is the node's own float; an unreadable balance is a
 * "no". "No" is never a failed claim — the recipient is offered on-chain, or later.
 */
async function lightningCanPay(config, giftSats, { fresh = false } = {}) {
    if (!config.LIGHTNING_CONFIGURED) return false;
    if (fresh || !balanceCache || Date.now() - balanceCache.at > BALANCE_CACHE_MS) {
        const balance = await lightning.getBalance(config);
        if (!balance.ok) { balanceCache = null; return false; }
        balanceCache = { at: Date.now(), balanceSat: balance.balanceSat };
    }
    return balanceCache.balanceSat >= giftSats + giftPricing.lightningPayoutFee(giftSats, config);
}

async function payLightning(config, destination, amountSat, note) {
    try {
        return destination.kind === 'invoice'
            ? await lightning.payInvoice(config, { invoice: destination.value })
            : await lightning.payLightningAddress(config, { address: destination.value, amountSat, message: note });
    } catch (error) {
        return { outcome: 'unknown', reason: error.message };
    }
}

// --- The locks ----------------------------------------------------------------------

// What every claim and every pull-back requires of the request row. `gift_held` is the
// lock; the rest are the money guards every other conditional write in this service
// carries, so a row that is published, refunded or archived can never be taken.
const HELD_ROW_SQL = `
    id = ?
    AND giftId IS NOT NULL
    AND status = '${gifts.HELD}'
    AND paymentTxId IS NOT NULL
    AND opReturnTxId IS NULL
    AND refundTxId IS NULL
    AND archivedAt IS NULL`;

// A CLAIM additionally requires the gift to be claimable right now. In the same statement,
// so the giver's lock and a claim cannot both win: SQLite runs one statement at a time.
//   two parameters: now, now
const CLAIMABLE_GIFT_SQL = `
    EXISTS (
        SELECT 1 FROM gifts g
        WHERE g.id = requests.giftId
          AND g.lockedAt IS NULL
          AND g.cardPaidAt IS NOT NULL
          AND g.payoutRef IS NULL
          AND g.expiresAt > ?
          AND (g.redeemableFrom IS NULL OR g.redeemableFrom <= ?)
    )`;

// A PULL-BACK requires only that the gift has not already been paid out. The giver may
// take back a gift that is locked, not yet redeemable, or expired — those are the cases
// a pull-back is for.
const RETURNABLE_GIFT_SQL = `
    EXISTS (SELECT 1 FROM gifts g WHERE g.id = requests.giftId AND g.payoutRef IS NULL)`;

/** Why a held gift cannot be claimed right now, for a message; the UPDATE is the authority. */
function claimObstacle(gift, request, now = new Date()) {
    if (!request || !gift) return 'not_found';
    if (request.status !== gifts.HELD) return 'not_held';
    if (gift.lockedAt) return 'locked';
    if (!gift.cardPaidAt) return 'not_ready';
    const t = now.getTime();
    if (gift.redeemableFrom && t < Date.parse(gift.redeemableFrom)) return 'not_yet';
    if (t >= Date.parse(gift.expiresAt)) return 'expired';
    return null;
}

const OBSTACLE_ANSWERS = {
    not_found: [404, 'not_found', 'This gift does not exist.'],
    not_held: [409, 'not_claimable', 'This gift has already been claimed or taken back.'],
    locked: [409, 'locked', 'This gift has been locked by the person who gave it.'],
    not_ready: [409, 'not_ready', 'This gift is not ready yet.'],
    not_yet: [409, 'not_yet', 'This gift cannot be redeemed yet.'],
    expired: [409, 'expired', 'This gift has expired.'],
};

function obstacleAnswer(obstacle) {
    const [status, code, error] = OBSTACLE_ANSWERS[obstacle] || OBSTACLE_ANSWERS.not_held;
    return refuse(status, code, error);
}

/** After a lock UPDATE that changed nothing: re-read and say why. */
async function whyNotClaimable(db, gift) {
    const [freshGift, freshRequest] = await Promise.all([
        dbGet(db, 'SELECT * FROM gifts WHERE id = ?', [gift.id]),
        dbGet(db, 'SELECT * FROM requests WHERE id = ?', [gift.requestId]),
    ]);
    return obstacleAnswer(claimObstacle(freshGift, freshRequest) || 'not_held');
}

// --- Claiming -------------------------------------------------------------------------

/** Publishes a claimed gift now rather than waiting for the reconcile pass. Never throws. */
async function publishNow(db, rootNode, config, requestId) {
    try {
        const fresh = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
        if (!fresh || fresh.status !== 'payment_confirmed') return { success: false, error: 'not ready to publish' };
        return await fulfillRequest(fresh, db, rootNode, config);
    } catch (error) {
        console.error(`[Gifts] Publishing claimed gift ${requestId} threw: ${error.message}`);
        return { success: false, error: error.message };
    }
}

/**
 * The recipient takes the gift on-chain.
 *
 * One statement gives the row its recipient and hands it to the ordinary publisher. From
 * here on it is a paid order with a recipient output: fulfilled now, retried by
 * reconcile.js if that fails — and never auto-refunded (request_service.js, refund.js).
 */
async function claimOnchain(db, rootNode, config, { gift, request }, address) {
    const script = standardRecipientScript(address, config.NETWORK);
    if (!script) {
        return refuse(400, 'invalid_address', 'That is not a Bitcoin address we can send to. Use an address starting with bc1, 1 or 3.');
    }
    const target = String(address).trim();
    if (gift.giftSats < txSizing.dustLimitForScript(script, config)) {
        return refuse(400, 'invalid_address', 'This gift is too small to send to that kind of address.');
    }
    const obstacle = claimObstacle(gift, request);
    if (obstacle) return obstacleAnswer(obstacle);

    const now = new Date().toISOString();
    // amountToSend is rewritten from the gifts row, which is the record of what was bought:
    // the recipient output is the gift, whatever else has touched the request row since.
    const lock = await dbRun(
        db,
        `UPDATE requests
         SET status = 'payment_confirmed', targetAddress = ?, amountToSend = ?,
             attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL
         WHERE ${HELD_ROW_SQL} AND ${CLAIMABLE_GIFT_SQL}`,
        [target, gift.giftSats, request.id, now, now]
    );
    if (lock.changes !== 1) return whyNotClaimable(db, gift);

    await dbRun(db, 'UPDATE gifts SET claimedAt = ?, claimMethod = ?, claimDestination = ?, payoutFailure = NULL WHERE id = ?',
        [now, ONCHAIN, target, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_CLAIM_STARTED, `on-chain, ${gift.giftSats} sats to ${target}`);
    console.log(`[Gifts] ${request.id} claimed on-chain.`);
    notifier.notifyGiftClaimed({ requestId: request.id, giftSats: gift.giftSats, method: ONCHAIN }, config);

    const published = await publishNow(db, rootNode, config, request.id);
    return published.success
        ? { ok: true, state: 'claimed', method: ONCHAIN, txId: published.opReturnTxId }
        : { ok: true, state: 'publishing', method: ONCHAIN };
}

/**
 * The recipient takes the gift over Lightning.
 *
 * Checked first, locked second, paid third — and what happens after the payment depends
 * only on what phoenixd said:
 *
 *   sent      the payout is recorded on the gift FIRST (it is the fact that must never be
 *             lost), then the row moves to 'payment_confirmed' with amountToSend 0, so the
 *             message is published with no recipient output and the gift can never be
 *             paid on-chain as well.
 *   failed    nothing left our node. Back on hold; the recipient can try again.
 *   unknown   'gift_payout_unknown'. A human looks at phoenixd's outgoing payments.
 */
async function claimLightning(db, rootNode, config, { gift, request }, input) {
    const destination = parseLightningDestination(input);
    if (!destination.ok) return refuse(400, 'invalid_destination', destination.error);
    const obstacle = claimObstacle(gift, request);
    if (obstacle) return obstacleAnswer(obstacle);

    const checked = await checkLightningDestination(config, destination, gift.giftSats);
    if (!checked.ok) {
        return checked.unavailable
            ? refuse(503, 'lightning_unavailable', 'Lightning is not available right now. You can redeem on-chain instead, or try again later.')
            : refuse(400, 'invalid_destination', checked.error);
    }
    if (!(await lightningCanPay(config, gift.giftSats, { fresh: true }))) {
        return refuse(503, 'lightning_unavailable', 'Lightning is not available for this gift right now. You can redeem on-chain instead, or try again later.');
    }

    const now = new Date().toISOString();
    const lock = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.PAYING}', lastAttemptAt = ?
         WHERE ${HELD_ROW_SQL} AND ${CLAIMABLE_GIFT_SQL}`,
        [now, request.id, now, now]
    );
    if (lock.changes !== 1) return whyNotClaimable(db, gift);

    await dbRun(db, 'UPDATE gifts SET claimedAt = ?, claimMethod = ?, claimDestination = ?, payoutFailure = NULL WHERE id = ?',
        [now, LIGHTNING, destination.value, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_CLAIM_STARTED, `Lightning, ${gift.giftSats} sats to ${destination.kind === 'invoice' ? `invoice ${checked.paymentHash}` : destination.value}`);
    console.log(`[Gifts] ${request.id} claimed over Lightning; paying ${gift.giftSats} sats.`);

    const paid = await payLightning(config, destination, gift.giftSats, 'SatWire gift');
    balanceCache = null;

    if (paid.outcome === 'sent') {
        const payoutRef = lightning.lightningPaymentRef(paid.paymentHash);
        await dbRun(db, 'UPDATE gifts SET payoutRef = ?, payoutFeeSats = ?, payoutAt = ?, payoutFailure = NULL WHERE id = ?',
            [payoutRef, paid.routingFeeSat, new Date().toISOString(), gift.id]);
        await dbRun(
            db,
            `UPDATE requests
             SET status = 'payment_confirmed', amountToSend = 0, targetAddress = NULL,
                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL
             WHERE id = ? AND status = '${gifts.PAYING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`,
            [request.id]
        );
        events.record(db, request.id, events.KINDS.GIFT_PAID_OUT,
            `${paid.recipientAmountSat} sats over Lightning (routing fee ${paid.routingFeeSat}), payment ${paid.paymentHash}`);
        notifier.notifyGiftClaimed({ requestId: request.id, giftSats: gift.giftSats, method: LIGHTNING, reference: payoutRef }, config);
        const published = await publishNow(db, rootNode, config, request.id);
        return published.success
            ? { ok: true, state: 'claimed', method: LIGHTNING, txId: published.opReturnTxId }
            : { ok: true, state: 'paid_publishing', method: LIGHTNING };
    }

    const kind = paid.outcome === 'failed' ? lightning.classifyRefundFailure(paid.reason) : 'unknown';
    if (paid.outcome === 'failed' && kind !== 'unknown') {
        // A definite "no": nothing left our node. The gift is on hold again.
        await dbRun(db, `UPDATE requests SET status = '${gifts.HELD}' WHERE id = ? AND status = '${gifts.PAYING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [request.id]);
        await dbRun(db, 'UPDATE gifts SET claimedAt = NULL, claimMethod = NULL, claimDestination = NULL, payoutFailure = ? WHERE id = ? AND payoutRef IS NULL',
            [`payout_failed: ${paid.reason}`, gift.id]);
        events.record(db, request.id, events.KINDS.GIFT_PAYOUT_FAILED, paid.reason);
        console.warn(`[Gifts] Lightning payout for ${request.id} failed (${kind}): ${paid.reason}. Gift is held again.`);
        return kind === 'node'
            ? refuse(503, 'lightning_unavailable', 'Lightning is not available for this gift right now. You can redeem on-chain instead, or try again later.')
            : refuse(422, 'payout_failed', 'We could not pay that Lightning destination. Check it, try another one, or redeem on-chain.');
    }

    const reason = `payout_outcome_unknown: ${paid.reason} — check phoenixd's outgoing payments before settling`;
    await dbRun(db, `UPDATE requests SET status = '${gifts.PAYOUT_UNKNOWN}' WHERE id = ? AND status = '${gifts.PAYING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [request.id]);
    await dbRun(db, 'UPDATE gifts SET payoutFailure = ? WHERE id = ?', [reason, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_PAYOUT_UNKNOWN, reason);
    console.error(`[Gifts] Lightning payout for ${request.id} has an UNKNOWN outcome: ${paid.reason}`);
    notifier.notifyGiftNeedsOperator({
        requestId: request.id, giftSats: gift.giftSats,
        what: 'A Lightning payout to the recipient was attempted and its outcome is UNKNOWN.', reason,
    }, config);
    return { ok: true, state: 'checking', method: LIGHTNING };
}

// --- The giver: lock, unlock, take back -----------------------------------------------

/** Stops a held gift from being claimed. Only a held gift can be locked. */
async function lock(db, { gift, request }) {
    const result = await dbRun(
        db,
        `UPDATE gifts SET lockedAt = ?
         WHERE id = ? AND lockedAt IS NULL
           AND EXISTS (SELECT 1 FROM requests r WHERE r.id = gifts.requestId AND r.status = '${gifts.HELD}')`,
        [new Date().toISOString(), gift.id]
    );
    if (result.changes === 1) {
        events.record(db, request.id, events.KINDS.GIFT_LOCKED, 'locked by the giver');
        return { ok: true, locked: true };
    }
    const fresh = await dbGet(db, 'SELECT lockedAt FROM gifts WHERE id = ?', [gift.id]);
    if (fresh && fresh.lockedAt) return { ok: true, locked: true };
    return refuse(409, 'not_held', 'This gift can no longer be locked: it has been claimed or taken back.');
}

async function unlock(db, { gift, request }) {
    const result = await dbRun(
        db,
        `UPDATE gifts SET lockedAt = NULL
         WHERE id = ? AND lockedAt IS NOT NULL
           AND EXISTS (SELECT 1 FROM requests r WHERE r.id = gifts.requestId AND r.status = '${gifts.HELD}')`,
        [gift.id]
    );
    if (result.changes === 1) {
        events.record(db, request.id, events.KINDS.GIFT_UNLOCKED, 'unlocked by the giver');
        return { ok: true, locked: false };
    }
    const fresh = await dbGet(db, 'SELECT lockedAt FROM gifts WHERE id = ?', [gift.id]);
    if (fresh && !fresh.lockedAt) return { ok: true, locked: false };
    return refuse(409, 'not_held', 'This gift can no longer be unlocked.');
}

/** Puts a return that definitely did not happen back on hold. */
async function returnFailed(db, request, gift, reason) {
    await dbRun(db, `UPDATE requests SET status = '${gifts.HELD}' WHERE id = ? AND status = '${gifts.RETURNING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [request.id]);
    await dbRun(db, 'UPDATE gifts SET payoutFailure = ? WHERE id = ?', [reason, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_RETURN_FAILED, reason);
    console.warn(`[Gifts] Return of ${request.id} did not happen: ${reason}. Gift is held again.`);
}

/** Hands a return whose outcome is not known to a human. Never reverted automatically. */
async function returnUnknown(db, config, request, gift, reason) {
    await dbRun(db, `UPDATE requests SET status = '${gifts.RETURN_UNKNOWN}' WHERE id = ? AND status = '${gifts.RETURNING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [request.id]);
    await dbRun(db, 'UPDATE gifts SET payoutFailure = ? WHERE id = ?', [reason, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_RETURN_UNKNOWN, reason);
    console.error(`[Gifts] Return of ${request.id} has an UNKNOWN outcome: ${reason}`);
    notifier.notifyGiftNeedsOperator({
        requestId: request.id, giftSats: gift.giftSats,
        what: 'A gift was being returned to its giver and the outcome is UNKNOWN.', reason,
    }, config);
}

async function recordReturned(db, config, request, gift, { reference, destination, changePath = null }) {
    const now = new Date().toISOString();
    await dbRun(
        db,
        `UPDATE requests SET status = 'refunded', refundTxId = ?, refundedAt = ?, changePath = COALESCE(?, changePath)
         WHERE id = ? AND status = '${gifts.RETURNING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`,
        [reference, now, changePath, request.id]
    );
    await dbRun(db, 'UPDATE gifts SET returnedAt = ?, returnDestination = ?, payoutFailure = NULL WHERE id = ?', [now, destination, gift.id]);
    events.record(db, request.id, events.KINDS.GIFT_RETURNED, `${gift.giftSats} sats to ${destination}, ${reference}`);
    console.log(`[Gifts] ${request.id} returned to its giver: ${reference}`);
    notifier.notifyGiftReturned({ requestId: request.id, giftSats: gift.giftSats, reference, destination }, config);
}

// One rounding vByte of headroom per signature-size uncertainty; the real size is checked
// after signing either way.
const RETURN_SAFETY_VBYTES = 2;

/** The size a return transaction is priced at: n P2WPKH inputs, the giver's output, change. */
function estimateReturnVBytes(inputCount, recipientScript, withChange) {
    return Math.ceil(10.5 + 68 * inputCount + txSizing.outputVBytes(recipientScript) + (withChange ? 31 : 0)) + RETURN_SAFETY_VBYTES;
}

/**
 * Builds, signs and broadcasts the transaction that returns an on-chain-paid gift: exactly
 * the gift to the giver's address, the rest to the service's change address for this
 * order (the same m/84'/0'/0'/1/<index> op_return_creator.js uses), no OP_RETURN.
 *
 * Called with the row already in 'gift_returning'. Ends in exactly one of: recorded as
 * returned; put back on hold (nothing reached any host); handed to a human.
 */
async function returnOnchain(db, rootNode, config, request, gift, address, script) {
    const network = config.NETWORK;
    let broadcastTried = false;
    try {
        const unspent = await chainProviders.getUnspent(request.address, config);
        if (!unspent.ok) {
            await returnFailed(db, request, gift, `utxo_lookup_failed: ${unspent.reason}`);
            return refuse(503, 'try_again', 'The network could not be read right now. Nothing was sent; please try again in a few minutes.');
        }
        const confirmed = (unspent.utxos || []).filter((u) => u.confirmations > 0);
        if (confirmed.length === 0) {
            // A held gift was paid with a confirmed output. If it is not there, it has been
            // spent — possibly by an earlier return whose answer was lost.
            await returnUnknown(db, config, request, gift, 'no_confirmed_funds: nothing is at the payment address any more — check whether an earlier return went through');
            return { ok: true, state: 'checking' };
        }

        const inputTotal = confirmed.reduce((sum, u) => sum + u.value, 0);
        const feeRate = Math.max(request.feeRate || config.DEFAULT_FEE_RATE, config.MIN_EFFECTIVE_FEE_RATE);
        const giftSats = gift.giftSats;

        // With a change output if what is left is worth one; otherwise the remainder is fee.
        let fee = estimateReturnVBytes(confirmed.length, script, true) * feeRate;
        let changeValue = inputTotal - giftSats - fee;
        if (changeValue < config.DUST_LIMIT_SATS) {
            const minFee = estimateReturnVBytes(confirmed.length, script, false) * feeRate;
            fee = inputTotal - giftSats;
            changeValue = 0;
            if (fee < minFee) {
                await returnFailed(db, request, gift, `insufficient_funds_for_return: ${inputTotal} sats at the address, the gift is ${giftSats} and the fee at least ${minFee}`);
                return refuse(500, 'return_failed', 'This gift cannot be returned automatically. The operator has been told.');
            }
        }

        const keyPair = rootNode.derivePath(request.derivationPath);
        const inputScript = bitcoin.address.toOutputScript(request.address, network);
        const psbt = new bitcoin.Psbt({ network });
        for (const utxo of confirmed) {
            psbt.addInput({ hash: utxo.txId, index: utxo.vout, witnessUtxo: { script: inputScript, value: utxo.value } });
        }
        psbt.addOutput({ script, value: giftSats });

        let changePath = null;
        if (changeValue > 0) {
            const coinType = network === bitcoin.networks.bitcoin ? 0 : 1;
            const changeIndex = Number.isInteger(request.index) ? request.index : 0;
            changePath = `m/84'/${coinType}'/0'/1/${changeIndex}`;
            const changeNode = rootNode.derivePath(changePath);
            const changeAddress = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(changeNode.publicKey), network }).address;
            psbt.addOutput({ address: changeAddress, value: changeValue });
        }

        const signer = {
            publicKey: Buffer.from(keyPair.publicKey),
            network,
            sign: (hash) => Buffer.from(keyPair.sign(hash)),
            signSchnorr: (hash) => Buffer.from(keyPair.signSchnorr(hash)),
        };
        for (let i = 0; i < confirmed.length; i++) {
            psbt.signInput(i, signer);
            if (!psbt.validateSignaturesOfInput(i, (pubkey, msghash, signature) => keyPair.verify(msghash, signature))) {
                await returnFailed(db, request, gift, `signature_validation_failed_on_input_${i}`);
                return refuse(500, 'return_failed', 'This gift cannot be returned automatically. The operator has been told.');
            }
        }
        psbt.finalizeAllInputs();
        const tx = psbt.extractTransaction();
        const txHex = tx.toHex();
        const localTxId = tx.getId();

        // Against the real signed size, as every builder here does.
        const minRelayFee = tx.virtualSize() * config.MIN_EFFECTIVE_FEE_RATE;
        if (fee < minRelayFee) {
            await returnFailed(db, request, gift, `fee_below_relay_minimum: ${fee} sats for ${tx.virtualSize()} vBytes`);
            return refuse(500, 'return_failed', 'This gift cannot be returned automatically. The operator has been told.');
        }
        console.log(`[Gifts] Returning ${request.id}: ${confirmed.length} input(s) = ${inputTotal} sats | gift ${giftSats} | fee ${fee} | change ${changeValue}`);

        broadcastTried = true;
        const broadcast = await chainProviders.broadcastTransaction(txHex, config, localTxId);
        if (broadcast.ok) {
            await recordReturned(db, config, request, gift, { reference: broadcast.txId || localTxId, destination: address, changePath });
            return { ok: true, state: 'returned', txId: broadcast.txId || localTxId };
        }
        // Back on hold ONLY if every host that was asked gave a definite "no" on the
        // transaction's merits. A spent input, a timeout, a 5xx — any of those may mean a
        // return is already on its way, and a gift back on hold could then be claimed
        // over Lightning as well.
        if (broadcast.permanent && !broadcast.inputsSpent && !chainProviders.mayHaveBeenAccepted(broadcast)) {
            await returnFailed(db, request, gift, `return_broadcast_rejected: ${broadcast.reason}`);
            return refuse(422, 'return_failed', 'The network refused that transaction. Nothing was sent; try a different address.');
        }
        await returnUnknown(db, config, request, gift, `return_broadcast_unresolved: ${broadcast.reason} — transaction ${localTxId} may or may not be on its way`);
        return { ok: true, state: 'checking' };
    } catch (error) {
        console.error(`[Gifts] Exception returning ${request.id}:`, error);
        if (broadcastTried) {
            await returnUnknown(db, config, request, gift, `return_exception_after_broadcast: ${error.message}`);
            return { ok: true, state: 'checking' };
        }
        await returnFailed(db, request, gift, `return_exception: ${error.message}`);
        return refuse(500, 'return_failed', 'This gift could not be returned right now. Nothing was sent; please try again.');
    }
}

/**
 * The giver takes the gift back: exactly the gift, the way it was paid.
 *
 * `destination` is a Bitcoin address for a gift paid on-chain, and a Lightning address or
 * an invoice for exactly the gift for one paid over Lightning.
 */
async function takeBack(db, rootNode, config, { gift, request }, destination) {
    const overLightning = lightning.isLightningRow(request);
    if (request.status !== gifts.HELD) {
        return refuse(409, 'not_held', 'This gift can no longer be taken back: it has been claimed, or is already on its way back.');
    }

    let script = null;
    let lnDestination = null;
    if (overLightning) {
        lnDestination = parseLightningDestination(destination);
        if (!lnDestination.ok) return refuse(400, 'invalid_destination', lnDestination.error);
        const checked = await checkLightningDestination(config, lnDestination, gift.giftSats);
        if (!checked.ok) {
            return checked.unavailable
                ? refuse(503, 'try_again', 'Lightning is not available right now. Nothing was sent; please try again later.')
                : refuse(400, 'invalid_destination', checked.error);
        }
        if (!(await lightningCanPay(config, gift.giftSats, { fresh: true }))) {
            return refuse(503, 'try_again', 'Lightning is not available right now. Nothing was sent; please try again later.');
        }
    } else {
        script = standardRecipientScript(destination, config.NETWORK);
        if (!script) {
            return refuse(400, 'invalid_address', 'That is not a Bitcoin address we can send to. Use an address starting with bc1, 1 or 3.');
        }
        if (!request.derivationPath || !request.address) {
            return refuse(500, 'return_failed', 'This gift cannot be returned automatically. The operator has been told.');
        }
    }

    const now = new Date().toISOString();
    const taken = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.RETURNING}', lastAttemptAt = ?
         WHERE ${HELD_ROW_SQL} AND ${RETURNABLE_GIFT_SQL}`,
        [now, request.id]
    );
    if (taken.changes !== 1) {
        return refuse(409, 'not_held', 'This gift can no longer be taken back: it has been claimed, or is already on its way back.');
    }
    const shown = overLightning ? lnDestination.value : String(destination).trim();
    events.record(db, request.id, events.KINDS.GIFT_RETURN_STARTED, `${gift.giftSats} sats to ${shown.slice(0, 120)}`);

    if (!overLightning) {
        return returnOnchain(db, rootNode, config, request, gift, shown, script);
    }

    const paid = await payLightning(config, lnDestination, gift.giftSats, 'SatWire gift returned');
    balanceCache = null;
    if (paid.outcome === 'sent') {
        await recordReturned(db, config, request, gift, { reference: lightning.lightningPaymentRef(paid.paymentHash), destination: shown });
        await dbRun(db, 'UPDATE gifts SET payoutFeeSats = ? WHERE id = ?', [paid.routingFeeSat, gift.id]);
        return { ok: true, state: 'returned', reference: lightning.lightningPaymentRef(paid.paymentHash) };
    }
    const kind = paid.outcome === 'failed' ? lightning.classifyRefundFailure(paid.reason) : 'unknown';
    if (paid.outcome === 'failed' && kind !== 'unknown') {
        await returnFailed(db, request, gift, `return_failed: ${paid.reason}`);
        return kind === 'node'
            ? refuse(503, 'try_again', 'Lightning is not available right now. Nothing was sent; please try again later.')
            : refuse(422, 'payout_failed', 'We could not pay that Lightning destination. Nothing was sent; check it or try another one.');
    }
    await returnUnknown(db, config, request, gift, `return_outcome_unknown: ${paid.reason} — check phoenixd's outgoing payments before settling`);
    return { ok: true, state: 'checking' };
}

// --- Reconciliation -------------------------------------------------------------------

/**
 * A payout or a return whose worker died while it held the lock (a crash, a restart).
 *
 * Neither is released back to 'gift_held'. A Lightning payment may have been sent while
 * we died; an on-chain return may have been broadcast. Either way the gift could be
 * claimed a second time, so both go to a human with a reason that says what to check.
 * Selected by explicit status, like every pass in reconcile.js.
 *
 * @returns {Promise<number>} how many rows were moved
 */
async function releaseAbandonedLocks(db, cutoff) {
    const payouts = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.PAYOUT_UNKNOWN}'
         WHERE status = '${gifts.PAYING}' AND giftId IS NOT NULL
           AND opReturnTxId IS NULL AND refundTxId IS NULL
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [cutoff]
    );
    const returns = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.RETURN_UNKNOWN}'
         WHERE status = '${gifts.RETURNING}' AND giftId IS NOT NULL
           AND opReturnTxId IS NULL AND refundTxId IS NULL
           AND COALESCE(lastAttemptAt, createdAt) < ?`,
        [cutoff]
    );
    if (payouts.changes > 0) {
        console.warn(`[Reconcile] ${payouts.changes} gift payout(s) were interrupted mid-payment. Marked for manual review.`);
    }
    if (returns.changes > 0) {
        console.warn(`[Reconcile] ${returns.changes} gift return(s) were interrupted. Marked for manual review.`);
    }
    return payouts.changes + returns.changes;
}

// --- The operator's way out of the unknown states -----------------------------------------

async function loadByRequestId(db, requestId) {
    const request = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
    if (!request || !gifts.isGiftRow(request)) return null;
    const gift = await dbGet(db, 'SELECT * FROM gifts WHERE id = ?', [request.giftId]);
    if (!gift) return null;
    return { gift, request };
}

/**
 * Settles a Lightning payout whose outcome was unknown, after the operator has looked at
 * phoenixd's outgoing payments.
 *
 *   paid       the recipient has the gift. Recorded, and the message is published.
 *   not_paid   nothing left our node. The gift is on hold again and can be claimed.
 */
async function resolvePayout(db, rootNode, config, requestId, { outcome, paymentHash }) {
    if (outcome !== 'paid' && outcome !== 'not_paid') return refuse(400, 'bad_request', "outcome must be 'paid' or 'not_paid'.");
    if (paymentHash !== undefined && paymentHash !== null && !/^[0-9a-f]{64}$/.test(String(paymentHash))) {
        return refuse(400, 'bad_request', 'paymentHash must be 64 hex characters.');
    }
    const found = await loadByRequestId(db, requestId);
    if (!found) return refuse(404, 'not_found', 'Gift not found.');
    const { gift, request } = found;
    if (request.status !== gifts.PAYOUT_UNKNOWN) return refuse(409, 'wrong_state', `This gift is in "${request.status}", not waiting for a payout to be settled.`);

    if (outcome === 'paid') {
        const payoutRef = paymentHash ? lightning.lightningPaymentRef(String(paymentHash)) : 'ln:confirmed-by-operator';
        // Only while the row is still waiting for this answer. Unguarded, a second operator
        // settling it the other way a moment earlier would leave a gift that is on hold AND
        // marked paid: claimable by nobody, returnable by nobody.
        await dbRun(
            db,
            `UPDATE gifts SET payoutRef = ?, payoutAt = COALESCE(payoutAt, ?), payoutFailure = NULL
             WHERE id = ? AND EXISTS (SELECT 1 FROM requests r WHERE r.id = gifts.requestId AND r.status = '${gifts.PAYOUT_UNKNOWN}')`,
            [payoutRef, new Date().toISOString(), gift.id]
        );
        const moved = await dbRun(
            db,
            `UPDATE requests SET status = 'payment_confirmed', amountToSend = 0, targetAddress = NULL,
                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL
             WHERE id = ? AND status = '${gifts.PAYOUT_UNKNOWN}' AND opReturnTxId IS NULL AND refundTxId IS NULL`,
            [requestId]
        );
        if (moved.changes !== 1) return refuse(409, 'wrong_state', 'The gift changed state. Refresh and retry.');
        events.record(db, requestId, events.KINDS.GIFT_RESOLVED, `operator: the payout was paid (${payoutRef})`);
        const published = await publishNow(db, rootNode, config, requestId);
        return { ok: true, outcome, published: !!published.success, txId: published.opReturnTxId || null };
    }

    // Not once a payout is on record: "it was paid", arriving a moment earlier from another
    // operator, writes the payout first, and this must then lose. With the guard on that
    // write (above) the two answers cannot both take effect, in either order.
    const moved = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.HELD}'
         WHERE id = ? AND status = '${gifts.PAYOUT_UNKNOWN}' AND opReturnTxId IS NULL AND refundTxId IS NULL
           AND ${RETURNABLE_GIFT_SQL}`,
        [requestId]
    );
    if (moved.changes !== 1) return refuse(409, 'wrong_state', 'The gift changed state. Refresh and retry.');
    await dbRun(db, 'UPDATE gifts SET claimedAt = NULL, claimMethod = NULL, claimDestination = NULL WHERE id = ? AND payoutRef IS NULL', [gift.id]);
    events.record(db, requestId, events.KINDS.GIFT_RESOLVED, 'operator: the payout was NOT paid; the gift is held again');
    return { ok: true, outcome };
}

/**
 * Settles a return whose outcome was unknown.
 *
 *   returned       the giver has the gift back. `reference` is the txid or 'ln:<hash>'.
 *   not_returned   nothing was sent. The gift is on hold again — for an on-chain gift only
 *                  if the chain still shows its payment unspent, unless `force` says the
 *                  operator knows better.
 */
async function resolveReturn(db, config, requestId, { outcome, reference, force }) {
    if (outcome !== 'returned' && outcome !== 'not_returned') return refuse(400, 'bad_request', "outcome must be 'returned' or 'not_returned'.");
    const found = await loadByRequestId(db, requestId);
    if (!found) return refuse(404, 'not_found', 'Gift not found.');
    const { gift, request } = found;
    if (request.status !== gifts.RETURN_UNKNOWN) return refuse(409, 'wrong_state', `This gift is in "${request.status}", not waiting for a return to be settled.`);
    const overLightning = lightning.isLightningRow(request);

    if (outcome === 'returned') {
        const ref = String(reference || '').trim();
        const valid = overLightning ? /^ln:[0-9a-f]{64}$/.test(ref) || ref === '' : /^[0-9a-f]{64}$/.test(ref);
        if (!valid) return refuse(400, 'bad_request', overLightning ? "reference must be 'ln:<payment hash>' or empty." : 'reference must be the transaction id of the return.');
        const now = new Date().toISOString();
        const moved = await dbRun(
            db,
            `UPDATE requests SET status = 'refunded', refundTxId = ?, refundedAt = ?
             WHERE id = ? AND status = '${gifts.RETURN_UNKNOWN}' AND opReturnTxId IS NULL AND refundTxId IS NULL`,
            [ref || 'ln:confirmed-by-operator', now, requestId]
        );
        if (moved.changes !== 1) return refuse(409, 'wrong_state', 'The gift changed state. Refresh and retry.');
        await dbRun(db, 'UPDATE gifts SET returnedAt = COALESCE(returnedAt, ?), payoutFailure = NULL WHERE id = ?', [now, gift.id]);
        events.record(db, requestId, events.KINDS.GIFT_RESOLVED, `operator: the gift was returned (${ref || 'no reference'})`);
        return { ok: true, outcome };
    }

    if (!overLightning && force !== true) {
        const unspent = await chainProviders.getUnspent(request.address, config);
        const stillThere = unspent.ok && (unspent.utxos || []).some((u) => u.txId === request.paymentTxId);
        if (!stillThere) {
            return {
                ok: false, status: 409, code: 'needs_force',
                error: unspent.ok
                    ? 'The payment is no longer unspent at its address — a return may well have gone through. Re-send with force to hold the gift again anyway.'
                    : `The chain could not be read (${unspent.reason}). Re-send with force to hold the gift again anyway.`,
                needsConfirmation: 'force',
            };
        }
    }
    const moved = await dbRun(db, `UPDATE requests SET status = '${gifts.HELD}' WHERE id = ? AND status = '${gifts.RETURN_UNKNOWN}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [requestId]);
    if (moved.changes !== 1) return refuse(409, 'wrong_state', 'The gift changed state. Refresh and retry.');
    events.record(db, requestId, events.KINDS.GIFT_RESOLVED, `operator: the gift was NOT returned; it is held again${force === true ? ' (forced)' : ''}`);
    return { ok: true, outcome };
}

/**
 * Puts a claimed gift whose transaction failed for good back on hold, so it can be
 * claimed again or taken back.
 *
 * Only an ON-CHAIN claim, and only while the gift has provably not been paid: no
 * Lightning payout recorded, no signed treasury transaction unaccounted for, and not a
 * failure that means the payment output is already spent. Those cases stay with the
 * operator — putting them back on hold is how a gift would be paid twice.
 */
async function releaseFailedClaim(db, requestId) {
    const found = await loadByRequestId(db, requestId);
    if (!found) return refuse(404, 'not_found', 'Gift not found.');
    const { gift, request } = found;
    if (request.status !== 'op_return_failed') return refuse(409, 'wrong_state', `Only a claim that has failed can be released; this gift is in "${request.status}".`);
    if (request.opReturnTxId || request.refundTxId) return refuse(409, 'wrong_state', 'This gift is already settled.');
    if (gift.payoutRef) return refuse(409, 'already_paid', 'This gift has been paid out over Lightning. Only its message is unpublished — fulfil it, do not release it.');
    if (request.pendingTxId) return refuse(409, 'unresolved', 'A signed transaction for this gift is unaccounted for. Resolve that first.');
    if (isNoRefundReason(request.failureReason) || /^inputs_already_spent/.test(request.failureReason || '')) {
        return refuse(409, 'unresolved', 'This claim failed because its payment may already be spent. Check the chain; it cannot be released.');
    }
    const moved = await dbRun(
        db,
        `UPDATE requests SET status = '${gifts.HELD}', targetAddress = NULL, amountToSend = ?,
             attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL
         WHERE id = ? AND status = 'op_return_failed' AND giftId IS NOT NULL
           AND opReturnTxId IS NULL AND refundTxId IS NULL AND pendingTxId IS NULL
           AND EXISTS (SELECT 1 FROM gifts g WHERE g.id = requests.giftId AND g.payoutRef IS NULL)`,
        [gift.giftSats, requestId]
    );
    if (moved.changes !== 1) return refuse(409, 'wrong_state', 'The gift changed state. Refresh and retry.');
    await dbRun(db, 'UPDATE gifts SET claimedAt = NULL, claimMethod = NULL, claimDestination = NULL WHERE id = ? AND payoutRef IS NULL', [gift.id]);
    events.record(db, requestId, events.KINDS.GIFT_RESOLVED, 'operator: failed claim released; the gift is held again');
    return { ok: true };
}

// --- The recipient's view ----------------------------------------------------------------

/** The gift and its request for a claim code, or null. Only a gift that has been PAID exists to its recipient. */
async function findByClaimCode(db, code) {
    if (!gifts.looksLikeCode(code)) return null;
    const gift = await dbGet(db, 'SELECT * FROM gifts WHERE claimHash = ?', [gifts.hashCode(code)]);
    if (!gift) return null;
    const request = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [gift.requestId]);
    if (!request || !request.paymentTxId || request.archivedAt) return null;
    if (request.status === 'pending_payment' || request.status === 'payment_detected') return null;
    return { gift, request };
}

/** Where a gift stands, in the recipient's terms. */
function claimState(gift, request, now = new Date()) {
    switch (request.status) {
        case gifts.HELD:
            return claimObstacle(gift, request, now) || 'ready';
        case gifts.PAYING:
            return 'paying';
        case gifts.PAYOUT_UNKNOWN:
            return 'checking';
        case 'payment_confirmed':
        case 'processing_op_return':
        case 'op_return_failed':
            return gift.payoutRef ? 'paid_publishing' : 'publishing';
        case 'op_return_broadcasted':
            return 'claimed';
        default:
            // Returning, returned, or anything else: to the recipient it is gone.
            return 'returned';
    }
}

/**
 * What GET /api/christmas/claim/:code answers. A whitelist. Nothing about the giver, the
 * payment, or the order link.
 */
function publicClaimView(gift, request, { lightningAvailable = false } = {}, now = new Date()) {
    const state = claimState(gift, request, now);
    const gone = state === 'returned';
    return {
        state,
        giftSats: gift.giftSats,
        message: gone ? null : request.message,
        motif: gift.motif,
        lang: gift.lang,
        redeemableFrom: gift.redeemableFrom,
        expiresAt: gift.expiresAt,
        methods: state === 'ready' ? { onchain: true, lightning: !!lightningAvailable } : null,
        claim: gift.claimMethod && !gone ? {
            method: gift.claimMethod,
            at: gift.claimedAt,
            txId: request.opReturnTxId || null,
            confirmedAt: request.opReturnConfirmedAt || null,
        } : null,
    };
}

module.exports = {
    ONCHAIN,
    LIGHTNING,
    standardRecipientScript,
    parseLightningDestination,
    checkLightningDestination,
    lightningCanPay,
    claimObstacle,
    claimOnchain,
    claimLightning,
    lock,
    unlock,
    takeBack,
    estimateReturnVBytes,
    releaseAbandonedLocks,
    resolvePayout,
    resolveReturn,
    releaseFailedClaim,
    loadByRequestId,
    findByClaimCode,
    claimState,
    publicClaimView,
    // For the harness.
    _resetBalanceCache: () => { balanceCache = null; },
};
