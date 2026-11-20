#!/usr/bin/env python3
"""Proves the Christmas suite's guards actually fire.

Reintroduces one bug at a time into a COPY of backend/src (under /tmp), runs
~/op_returner_tests/christmas.js against that copy, and checks at least one assertion
fails. Covers both halves: ordering and holding a gift, and claiming or returning it. Never touches the tree it copies from. See CLAUDE.md, "Prove a guard actually
fires before trusting it".

    python3 tools/christmas_mutations.py                 # against the live tree
    SATWIRE_SRC=/path/to/backend/src python3 tools/christmas_mutations.py [suite.js]

Each entry is (what the bug is, file, text to find — exactly once, what to put there).
An entry whose text is no longer found is reported as ???? and counts as missed: the
source moved, and the mutation has to be updated with it.
"""
import os, shutil, subprocess, sys
HOME = os.path.expanduser('~')
SRC = os.environ.get('SATWIRE_SRC', f'{HOME}/webseiten/op_returner/backend/src')
NODE_MODULES = os.path.realpath(os.path.join(SRC, '..', 'node_modules'))
MUT = '/tmp/sw_mut'
TEST = sys.argv[1] if len(sys.argv) > 1 else f'{HOME}/op_returner_tests/christmas.js'
PAID = "${gifts.PAID_STATUS_SQL}"
G = 'gift_claims.js'
S = 'stripe_card.js'
M = [
 ('webhook records a gift as payment_confirmed', 'routes/webhook.js', f"SET status = {PAID}, paymentTxId", "SET status = 'payment_confirmed', paymentTxId"),
 ('self-heal records a gift as payment_confirmed', 'routes/api.js', f"SET status = {PAID}, paymentTxId", "SET status = 'payment_confirmed', paymentTxId"),
 ('lightning records a gift as payment_confirmed', 'lightning.js', f"THEN {PAID} ELSE status END", "THEN 'payment_confirmed' ELSE status END"),
 ('PAID_STATUS_SQL always says payment_confirmed', 'gifts.js', "const PAID_STATUS_SQL = `CASE WHEN giftId IS NOT NULL THEN '${HELD}' ELSE 'payment_confirmed' END`;", "const PAID_STATUS_SQL = `'payment_confirmed'`;"),
 ('stranded report includes held gifts', 'reconcile.js', "           AND refundTxId IS NULL\n           AND NOT (giftId IS NOT NULL AND status = 'gift_held')`,", "           AND refundTxId IS NULL`,"),
 ('alerts treat a held gift as stranded', 'alerts.js', "           AND NOT (giftId IS NOT NULL AND status = 'gift_held')\n", ""),
 ('admin fulfil guard removed', 'routes/admin.js', "            if (gifts.isGiftOnlyStatus(request.status)) {\n                return res.status(409).json({\n                    error: request.status === 'gift_held'\n                        ? 'This is a held gift. It is published", "            if (false) {\n                return res.status(409).json({\n                    error: request.status === 'gift_held'\n                        ? 'This is a held gift. It is published"),
 ('admin refund guard removed', 'routes/admin.js', "            if (gifts.isGiftOnlyStatus(request.status)) {\n                return res.status(409).json({\n                    error: request.status === 'gift_held'\n                        ? 'This is a held gift. It is returned", "            if (false) {\n                return res.status(409).json({\n                    error: request.status === 'gift_held'\n                        ? 'This is a held gift. It is returned"),
 ('wall predicate forgets giftId', 'wall.js', "       AND giftId IS NULL\n", ""),
 ('on-chain reserve priced 4 vBytes short (the queue.js formula)', 'gift_pricing.js', "        : estimateOpReturnTxVBytes(messageBytes, script);", "        : estimateOpReturnTxVBytes(messageBytes, script) - 4;"),
 ('recipient priced as P2WPKH (31 vB) instead of the worst case', 'gift_pricing.js', "Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 1)])", "Buffer.concat([Buffer.from([0x00, 0x14]), Buffer.alloc(20, 1)])"),
 ('reserve ignores the Lightning payout fee', 'gift_pricing.js', "const reserveSats = Math.max(onchainClaimFee, messageOnlyFee + lnFee);", "const reserveSats = onchainClaimFee;"),
 ('Lightning payout fee rounded down', 'gift_pricing.js', "return Math.ceil((giftSats * config.GIFT_LN_FEE_PPM) / 1_000_000)", "return Math.floor((giftSats * config.GIFT_LN_FEE_PPM) / 1_000_000)"),
 ('card price rounded down', 'gift_pricing.js', "return Math.ceil((eurCents / 100 / eurPerBtc) * 100_000_000);", "return Math.floor((eurCents / 100 / eurPerBtc) * 100_000_000);"),
 ('gift held to the ordinary treasury ceiling', 'routes/christmas.js', "                    ceiling: config.GIFT_TREASURY_MAX_SPEND_SATS,\n", ""),
 ('Lightning gift accepted without asking the treasury', 'routes/christmas.js', "                if (!funding.ok) {", "                if (false) {"),
 ('gift intake not rate limited', 'routes/christmas.js', "            if (!gate.ok) {\n                console.warn(`[Christmas] Intake rate limit", "            if (false) {\n                console.warn(`[Christmas] Intake rate limit"),
 ('refused orders count against the limit', 'routes/christmas.js', "            const prepared = await prepare(req.body);\n            if (!prepared.ok) return res.status(prepared.status).json(prepared.body);\n            const { order, quote, eurPerBtc } = prepared;\n            const wantsLightning", "            { const g0 = withinLimit(intakeRateLimit, httpHygiene.clientIp(req), INTAKE_WINDOWS); if (g0.ok) g0.record(); }\n            const prepared = await prepare(req.body);\n            if (!prepared.ok) return res.status(prepared.status).json(prepared.body);\n            const { order, quote, eurPerBtc } = prepared;\n            const wantsLightning"),
 ('card by credit card accepted while Stripe is not configured', 'routes/christmas.js', "        if (!cardPaymentsAvailable(config).includes(order.cardPayment)) {", "        if (false) {"),
 ('unreadable EUR price priced as zero-cost card', 'routes/christmas.js', "            if (!rate.ok) {\n                return {\n                    ok: false, status: 503,\n                    body: { code: 'rate_unavailable'", "            if (false) {\n                return {\n                    ok: false, status: 503,\n                    body: { code: 'rate_unavailable'"),
 ('selling switch ignored', 'routes/christmas.js', "        if (!config.CHRISTMAS_ENABLED) return res.status(404).json({ error: 'Not found' });", "        if (false) return res.status(404).json({ error: 'Not found' });"),
 ('order link misses not limited', 'routes/christmas.js', "            gate.record();\n            res.status(404).json({ error: 'Order not found' });", "            res.status(404).json({ error: 'Order not found' });"),
 ('queue drops the gift id', 'queue.js', "isLightning ? lightning.LIGHTNING : null, gift ? gift.id : null];", "isLightning ? lightning.LIGHTNING : null, null];"),
 ('queue does not record the gift amount', 'queue.js', "            effectiveAmountToSend = gift.giftSats;", "            effectiveAmountToSend = 0;"),
 ('queue prices a gift with its own one-transaction formula', 'queue.js', "            requiredAmountSatoshis = gift.requiredAmountSatoshis;", "            requiredAmountSatoshis = 3000 + 300;"),
 ('gift row born with the legacy isPublic default', 'queue.js', "paymentMethod, giftId, isPublic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)'", "paymentMethod, giftId, isPublic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)'"),
 ('treasury counts a held gift like an ordinary order', 'lightning.js', "    if (gifts.isGiftRow(row)) {\n        let bytes = 0;", "    if (false) {\n        let bytes = 0;"),
 ('held gift keeps its webhooks for a year', 'cleanup.js', "                          OR (giftId IS NOT NULL AND status = 'gift_held' AND paymentTxId IS NOT NULL))`;", "                          )`;"),
 ('hook judge still needs a held gift\'s hooks', 'webhook_reconcile.js', "        && !owner.refundTxId\n        && !giftHeld;", "        && !owner.refundTxId;"),
 ('address redaction ignores whether the order was paid', 'gifts.js', "               WHERE archivedAt IS NOT NULL\n                 AND paymentTxId IS NULL", "               WHERE 1 = 1 OR (archivedAt IS NOT NULL\n                 AND paymentTxId IS NULL"),
 ('gift above the maximum accepted', 'gifts.js', "if (giftSats < config.GIFT_MIN_SATS || giftSats > config.GIFT_MAX_SATS) {", "if (giftSats < config.GIFT_MIN_SATS) {"),
 ('gift below the minimum accepted', 'gifts.js', "if (giftSats < config.GIFT_MIN_SATS || giftSats > config.GIFT_MAX_SATS) {", "if (giftSats > config.GIFT_MAX_SATS) {"),
 ('hold longer than a year accepted', 'gifts.js', "    if (expiresAt.getTime() - now.getTime() > config.GIFT_MAX_HOLD_MS) {", "    if (false) {"),
 ('message length not checked', 'gifts.js', "    if (chars > config.GIFT_MESSAGE_MAX_CHARS) {", "    if (false) {"),
 ('fee rate bounds not checked', 'gifts.js', "    if (feeRate < config.MIN_FEE_RATE || feeRate > config.MAX_FEE_RATE) {", "    if (false) {"),
 ('option A accepted without an address', 'gifts.js', "    if (cardOption === 'A') {\n        const checked = validateShipping", "    if (cardOption === 'A' && body.shipping) {\n        const checked = validateShipping"),
 ('any country accepted', 'gifts.js', "    if (!config.GIFT_SHIP_COUNTRIES.includes(country)) {", "    if (false) {"),
 ('option B stores a postal address', 'gifts.js', "    let shipping = null;\n    if (cardOption === 'A') {", "    let shipping = body.shipping || null;\n    if (cardOption === 'A') {"),
 ('claim code works as an order link', 'gifts.js', "'SELECT * FROM gifts WHERE orderTokenHash = ?', [hashCode(token)]", "'SELECT * FROM gifts WHERE orderTokenHash = ? OR claimHash = ?', [hashCode(token), hashCode(token)]"),
 ('order view leaks the claim hash', 'gifts.js', "        giftId: gift.id,\n        state,", "        giftId: gift.id, claimHash: gift.claimHash,\n        state,"),
 ('order view shows the address after payment', 'gifts.js', "            address: awaiting && !lightning ? request.address : undefined,", "            address: !lightning ? request.address : undefined,"),
 ('order token stored in the clear', 'routes/christmas.js', "gifts.hashCode(gifts.claimCode(giftId, config)), gifts.hashCode(token),", "gifts.hashCode(gifts.claimCode(giftId, config)), token,"),
 ('claim code stored in the clear', 'routes/christmas.js', "gifts.hashCode(gifts.claimCode(giftId, config)), gifts.hashCode(token),", "gifts.claimCode(giftId, config), gifts.hashCode(token),"),
 ('codes do not depend on the secret', 'gifts.js', "crypto.createHmac('sha256', config.GIFT_CODE_SECRET)", "crypto.createHmac('sha256', 'fixed')"),
 ('claim code and order link are the same', 'gifts.js', "    return derive('order', giftId, config);", "    return derive('claim', giftId, config);"),
 ('implausible EUR price accepted', 'eur_rate.js', "    return Number.isFinite(value) && value >= MIN_PLAUSIBLE && value <= MAX_PLAUSIBLE;", "    return Number.isFinite(value);"),
 ('one price source alone is believed', 'eur_rate.js', "        if (j > i && (!best || j - i > best.j - best.i)) best = { i, j };", "        if (!best || j - i > best.j - best.i) best = { i, j };"),
 ('price sources need not agree', 'eur_rate.js', "sorted[j + 1] <= sorted[i] * (1 + AGREE_WITHIN)", "sorted[j + 1] <= sorted[i] * 2"),
 ('the price waits for every source, hanging or not', 'eur_rate.js', "            if (agreed !== null) {", "            if (agreed !== null && pending === 0) {"),
 ('only one price source is asked', 'eur_rate.js', "        let pending = SOURCES.length;", "        SOURCES.length = 1;\n        let pending = SOURCES.length;"),
 ('builder estimate moved by one vByte', 'op_return_creator.js', "    return Math.ceil(estimatedVBytes);\n}", "    return Math.ceil(estimatedVBytes) + 1;\n}"),
 ('expiry counted from purchase, not from the start date', 'gifts.js', "    const expiresAt = addMonths(redeemableFrom || now, expiryMonths);", "    const expiresAt = addMonths(now, expiryMonths);"),
 ('held gift never stamped', 'gifts.js', "             SET heldAt = COALESCE(heldAt, ?),", "             SET heldAt = heldAt, lang = COALESCE(lang, ?),"),
 ('expired gift raises no alert', 'alerts.js', "               AND (g.id IS NULL OR g.expiresAt < ?\n", "               AND (g.id IS NULL OR (g.expiresAt < ? AND 1 = 0)\n"),
 ('reconcile no longer counts held gifts', 'reconcile.js', "         WHERE giftId IS NOT NULL AND status = 'gift_held'\n           AND opReturnTxId IS NULL AND refundTxId IS NULL`,\n        []\n    );\n    const held", "         WHERE giftId IS NOT NULL AND status = 'gift_held' AND 1 = 0\n           AND opReturnTxId IS NULL AND refundTxId IS NULL`,\n        []\n    );\n    const held"),
 ('order view reachable without the secret', 'routes/christmas.js', "        if (!config.CHRISTMAS_CONFIGURED) return res.status(404).json({ error: 'Not found' });", "        if (false) return res.status(404).json({ error: 'Not found' });"),
 # ---------------------------------------------------------------------------------
 # Phase 2: claim, lock, take back. (gift_claims.js unless another file is named.)
 # ---------------------------------------------------------------------------------
 ("claim statement ignores the giver's lock", G, "          AND g.lockedAt IS NULL\n", ""),
 ("claim check ignores the giver's lock", G, "    if (gift.lockedAt) return 'locked';\n", ""),
 ('claim statement ignores expiry', G, "          AND g.expiresAt > ?\n", "          AND (g.expiresAt > ? OR 1)\n"),
 ('claim check ignores expiry', G, "    if (t >= Date.parse(gift.expiresAt)) return 'expired';\n", ""),
 ('claim statement ignores the start date', G, "          AND (g.redeemableFrom IS NULL OR g.redeemableFrom <= ?)\n", "          AND (g.redeemableFrom IS NULL OR g.redeemableFrom <= ? OR 1)\n"),
 ('claim check ignores the start date', G, "    if (gift.redeemableFrom && t < Date.parse(gift.redeemableFrom)) return 'not_yet';\n", ""),
 ('claim statement ignores an unpaid card', G, "          AND g.cardPaidAt IS NOT NULL\n", ""),
 ('claim check ignores an unpaid card', G, "    if (!gift.cardPaidAt) return 'not_ready';\n", ""),
 ('claim statement ignores a recorded payout', G, "          AND g.payoutRef IS NULL\n          AND g.expiresAt > ?", "          AND g.expiresAt > ?"),
 ('take-back ignores a recorded payout', G, "WHERE g.id = requests.giftId AND g.payoutRef IS NULL)`;", "WHERE g.id = requests.giftId)`;"),
 ('the lock does not require gift_held', G, "    AND status = '${gifts.HELD}'\n    AND paymentTxId IS NOT NULL", "    AND status IS NOT NULL\n    AND paymentTxId IS NOT NULL"),
 ('on-chain claim proceeds without the lock', G, "[target, gift.giftSats, request.id, now, now]\n    );\n    if (lock.changes !== 1) return whyNotClaimable(db, gift);", "[target, gift.giftSats, request.id, now, now]\n    );"),
 ('Lightning claim pays without the lock', G, "[now, request.id, now, now]\n    );\n    if (lock.changes !== 1) return whyNotClaimable(db, gift);", "[now, request.id, now, now]\n    );"),
 ('take-back proceeds without the lock', G, "    if (taken.changes !== 1) {", "    if (false) {"),
 ('on-chain claim pays a sat less than the gift', G, "[target, gift.giftSats, request.id, now, now]", "[target, gift.giftSats - 1, request.id, now, now]"),
 ('Lightning claim pays a sat less than the gift', G, "payLightning(config, destination, gift.giftSats, 'SatWire gift');", "payLightning(config, destination, gift.giftSats - 1, 'SatWire gift');"),
 ('unknown payout outcome puts the gift back on hold', G, "`UPDATE requests SET status = '${gifts.PAYOUT_UNKNOWN}' WHERE id = ? AND status = '${gifts.PAYING}'", "`UPDATE requests SET status = '${gifts.HELD}' WHERE id = ? AND status = '${gifts.PAYING}'"),
 ('"already paid" from phoenixd treated as a definite failure', G, "    if (paid.outcome === 'failed' && kind !== 'unknown') {\n        // A definite \"no\"", "    if (paid.outcome === 'failed') {\n        // A definite \"no\""),
 ('Lightning claim leaves the on-chain amount on the row', G, "SET status = 'payment_confirmed', amountToSend = 0, targetAddress = NULL,\n                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL\n             WHERE id = ? AND status = '${gifts.PAYING}'", "SET status = 'payment_confirmed', amountToSend = amountToSend, targetAddress = NULL,\n                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL\n             WHERE id = ? AND status = '${gifts.PAYING}'"),
 ('Lightning payout not recorded on the gift', G, "'UPDATE gifts SET payoutRef = ?, payoutFeeSats = ?, payoutAt = ?, payoutFailure = NULL WHERE id = ?'", "'UPDATE gifts SET payoutRef = ?, payoutFeeSats = ?, payoutAt = ?, payoutFailure = NULL WHERE id = ? AND 0'"),
 ('failed payout leaves the gift stuck in gift_paying', G, "        await dbRun(db, `UPDATE requests SET status = '${gifts.HELD}' WHERE id = ? AND status = '${gifts.PAYING}' AND opReturnTxId IS NULL AND refundTxId IS NULL`, [request.id]);\n", ""),
 ('invoice amount not checked', G, "    if (decoded.amountMsat !== giftSats * 1000) {", "    if (false) {"),
 ('expired invoice accepted', G, "    if (!decoded.expiresAtMs || decoded.expiresAtMs < Date.now() + INVOICE_EXPIRY_MARGIN_MS) {", "    if (false) {"),
 ('testnet invoice accepted', G, "    if (decoded.chain !== 'mainnet') return", "    if (false) return"),
 ('Lightning address on a private host accepted', G, "        if (!host.ok) return { ok: false, error: `We cannot pay that Lightning address", "        if (false) return { ok: false, error: `We cannot pay that Lightning address"),
 ('node balance not checked before paying', G, "    return balanceCache.balanceSat >= giftSats + giftPricing.lightningPayoutFee(giftSats, config);", "    return true;"),
 ('node balance check ignores the routing fee', G, "    return balanceCache.balanceSat >= giftSats + giftPricing.lightningPayoutFee(giftSats, config);", "    return balanceCache.balanceSat >= giftSats;"),
 ('future witness versions accepted as recipients', G, "    if (!(p2pkh || p2sh || p2wpkh || p2wsh || p2tr)) return null;\n", ""),
 ('on-chain return pays more than the gift', G, "        const giftSats = gift.giftSats;\n", "        const giftSats = gift.giftSats + 1000;\n"),
 ('Lightning return pays what was paid, not the gift', G, "payLightning(config, lnDestination, gift.giftSats, 'SatWire gift returned');", "payLightning(config, lnDestination, request.requiredAmountSatoshis, 'SatWire gift returned');"),
 ('Lightning return accepts an invoice for what was paid', G, "checkLightningDestination(config, lnDestination, gift.giftSats);", "checkLightningDestination(config, lnDestination, request.requiredAmountSatoshis);"),
 ("return built at the floor rate, not the giver's", G, "        const feeRate = Math.max(request.feeRate || config.DEFAULT_FEE_RATE, config.MIN_EFFECTIVE_FEE_RATE);", "        const feeRate = config.MIN_EFFECTIVE_FEE_RATE;"),
 ('a timed-out return broadcast puts the gift back on hold', G, "        if (broadcast.permanent && !broadcast.inputsSpent && !chainProviders.mayHaveBeenAccepted(broadcast)) {", "        if (true) {"),
 ('"inputs spent" on a return puts the gift back on hold', G, "        if (broadcast.permanent && !broadcast.inputsSpent && !chainProviders.mayHaveBeenAccepted(broadcast)) {", "        if (broadcast.permanent && !chainProviders.mayHaveBeenAccepted(broadcast)) {"),
 ('an exception after the return broadcast puts the gift back on hold', G, "        if (broadcastTried) {", "        if (false) {"),
 ('a vanished payment puts the gift back on hold', G, "await returnUnknown(db, config, request, gift, 'no_confirmed_funds:", "await returnFailed(db, request, gift, 'no_confirmed_funds:"),
 ('unknown Lightning return puts the gift back on hold', G, "await returnUnknown(db, config, request, gift, `return_outcome_unknown:", "await returnFailed(db, request, gift, `return_outcome_unknown:"),
 ('abandoned payout lock released back to held', G, "`UPDATE requests SET status = '${gifts.PAYOUT_UNKNOWN}'\n         WHERE status = '${gifts.PAYING}' AND giftId IS NOT NULL", "`UPDATE requests SET status = '${gifts.HELD}'\n         WHERE status = '${gifts.PAYING}' AND giftId IS NOT NULL"),
 ('abandoned return lock released back to held', G, "`UPDATE requests SET status = '${gifts.RETURN_UNKNOWN}'\n         WHERE status = '${gifts.RETURNING}' AND giftId IS NOT NULL", "`UPDATE requests SET status = '${gifts.HELD}'\n         WHERE status = '${gifts.RETURNING}' AND giftId IS NOT NULL"),
 ('abandoned gift locks never swept', 'reconcile.js', "    const giftLocks = await giftClaims.releaseAbandonedLocks(db, cutoff);", "    const giftLocks = 0;"),
 ('"not returned" skips the chain check', G, "    if (!overLightning && force !== true) {", "    if (false) {"),
 ('release allowed after a Lightning payout', G, "    if (gift.payoutRef) return refuse(409, 'already_paid'", "    if (false) return refuse(409, 'already_paid'"),
 ('release allowed when the payment may be spent', G, "    if (isNoRefundReason(request.failureReason) || /^inputs_already_spent/.test(request.failureReason || '')) {", "    if (false) {"),
 ('lock does not require a held gift', G, "WHERE id = ? AND lockedAt IS NULL\n           AND EXISTS (SELECT 1 FROM requests r WHERE r.id = gifts.requestId AND r.status = '${gifts.HELD}')`,", "WHERE id = ? AND lockedAt IS NULL`,"),
 ('recipient still shown the message of a returned gift', G, "        message: gone ? null : request.message,", "        message: request.message,"),
 ('claim code works before the payment is confirmed', G, "    if (request.status === 'pending_payment' || request.status === 'payment_detected') return null;\n", ""),
 ('claim view exposes the request id', G, "        state,\n        giftSats: gift.giftSats,\n        message: gone", "        state,\n        requestId: request.id,\n        giftSats: gift.giftSats,\n        message: gone"),
 ('settling a payout as paid keeps the on-chain amount', G, "`UPDATE requests SET status = 'payment_confirmed', amountToSend = 0, targetAddress = NULL,\n                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL\n             WHERE id = ? AND status = '${gifts.PAYOUT_UNKNOWN}'", "`UPDATE requests SET status = 'payment_confirmed', amountToSend = amountToSend, targetAddress = NULL,\n                 attemptCount = 0, failureReason = NULL, lastAttemptAt = NULL\n             WHERE id = ? AND status = '${gifts.PAYOUT_UNKNOWN}'"),
 ('settling as paid marks a gift that is not waiting for it', G, " AND EXISTS (SELECT 1 FROM requests r WHERE r.id = gifts.requestId AND r.status = '${gifts.PAYOUT_UNKNOWN}')`,\n            [payoutRef,", "`,\n            [payoutRef,"),
 ('settling as not paid ignores a recorded payout', G, "AND opReturnTxId IS NULL AND refundTxId IS NULL\n           AND ${RETURNABLE_GIFT_SQL}`,\n        [requestId]", "AND opReturnTxId IS NULL AND refundTxId IS NULL`,\n        [requestId]"),
 ('publisher attempts a refund for a claimed gift', 'request_service.js', "        if (terminal && autoRefund && refundable && !gifts.isGiftRow(request)) {", "        if (terminal && autoRefund && refundable) {"),
 ('refund.js refunds a gift that was held', 'refund.js', "    if (gifts.isGiftRow(request) && !GIFT_REFUNDABLE_STATUSES.includes(request.status)) {", "    if (false) {"),
 ('stranded-refund pass selects gifts', 'reconcile.js', "           AND paymentTxId IS NOT NULL\n           AND giftId IS NULL`,", "           AND paymentTxId IS NOT NULL`,"),
 ('claimed gift held to the ordinary treasury ceiling', 'lightning.js', "    const spendConfig = gifts.isGiftRow(request) && recipientValue > 0\n        ? { ...config, TREASURY_MAX_SPEND_SATS: config.TREASURY_MAX_SPEND_SATS + recipientValue }\n        : config;", "    const spendConfig = config;"),
 ('Lightning refund form offered for a gift that was held', 'lightning.js', "    if (gifts.isGiftRow(row) && row.status !== 'pending_payment') return null;\n", ""),
 ('admin refund allowed for a claimed gift', 'routes/admin.js', "            if (gifts.isGiftRow(request) && !GIFT_REFUNDABLE_STATUSES.includes(request.status)) {", "            if (false) {"),
 ('isGiftOnlyStatus knows only gift_held', 'gifts.js', "    return typeof status === 'string' && status.startsWith('gift_');", "    return status === 'gift_held';"),
 ('claiming needs the selling switch', 'routes/christmas.js', "router.post('/claim/:code', configured,", "router.post('/claim/:code', selling,"),
 ('taking back needs the selling switch', 'routes/christmas.js', "router.post('/order/:token/take-back', configured,", "router.post('/order/:token/take-back', selling,"),
 ('claim-code misses not limited', 'routes/christmas.js', "            gate.record();\n            res.status(404).json({ error: 'Gift not found' });", "            res.status(404).json({ error: 'Gift not found' });"),
 ('claim attempts not limited', 'routes/christmas.js', "            gate.record();\n\n            const body = req.body || {};\n            if (body.method === 'onchain') {", "\n            const body = req.body || {};\n            if (body.method === 'onchain') {"),
 ('an unknown outcome answered as a plain 200', 'routes/christmas.js', "return res.status(body.state === 'checking' ? 202 : okStatus).json(body);", "return res.status(okStatus).json(body);"),
 ('giver offered take-back for a claimed gift', 'gifts.js', "        canTakeBack: request.status === HELD && !request.archivedAt,", "        canTakeBack: true,"),
 ('unknown payout is not a critical alert', 'alerts.js', "    gift_payout_unknown: {\n        critical: true,", "    gift_payout_unknown: {\n        critical: false,"),
 ('unknown return is not a critical alert', 'alerts.js', "    gift_return_unknown: {\n        critical: true,", "    gift_return_unknown: {\n        critical: false,"),
 # ---------------------------------------------------------------------------------
 # Phase 3: the card by credit card. (stripe_card.js unless another file is named.)
 # ---------------------------------------------------------------------------------
 ('webhook signature not checked', S, "    if (!verifySignature(rawBody, signatureHeader, config.STRIPE_WEBHOOK_SECRET)) {", "    if (false) {"),
 ('webhook timestamp not checked', S, "    if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;\n", ""),
 ('signature computed without the timestamp', S, ".update(`${timestamp}.`).update(rawBody)", ".update(rawBody)"),
 ('webhook believes its own body instead of asking Stripe', S, "    const pays = sessionPaysGift(fetched.session, gift, config);\n    if (!pays.ok) {\n        console.warn(`[Stripe] Event", "    const pays = sessionPaysGift(object, gift, config);\n    if (!pays.ok) {\n        console.warn(`[Stripe] Event"),
 ('a session for another gift accepted', S, "    if (meta.kind !== KIND || meta.satwire_gift !== gift.id) return no('not for this gift');\n", ""),
 ('an unpaid session accepted', S, "    if (session.payment_status !== 'paid') return no('not paid');\n", ""),
 ('a payment in another currency accepted', S, "    if (session.currency !== 'eur') return no(`paid in ${session.currency}, not eur`);\n", ""),
 ('a payment of another amount accepted', S, "    if (session.amount_total !== cardTotalCents(gift)) return no(`paid ${session.amount_total}, the card is ${cardTotalCents(gift)}`);\n", ""),
 ('a payment in the wrong mode (live/test) accepted', S, "    if (session.livemode !== String(config.STRIPE_SECRET_KEY).startsWith('sk_live_')) return no('wrong mode (live/test)');\n", ""),
 ('a subscription session accepted', S, "    if (session.mode !== 'payment') return no('not a one-time payment');\n", ""),
 ('card marked paid unconditionally', S, "         WHERE id = ? AND cardPayment = 'stripe' AND cardPaidAt IS NULL`,\n        [now, session.id, paymentIntent, gift.id]", "         WHERE id = ?`,\n        [now, session.id, paymentIntent, gift.id]"),
 ('a second payment for one card not reported', S, "    if (fresh && fresh.cardPayment === 'stripe' && fresh.cardPaidAt && fresh.stripeSessionId && fresh.stripeSessionId !== session.id) {", "    if (false) {"),
 ('open Checkout page not reused', S, "            if (stillGood) return { ok: true, url: session.url };\n", ""),
 ('old session not expired before a new one', S, "            const expired = await expireSession(config, session.id);\n", "            const expired = { ok: true };\n"),
 ('new session made although Stripe could not be asked', S, "        if (!current.ok) {\n            console.warn(`[Stripe] Could not read session", "        if (false) {\n            console.warn(`[Stripe] Could not read session"),
 ('a failed expire is ignored', S, "            if (!expired.ok) {\n                console.warn(`[Stripe] Could not expire", "            if (false) {\n                console.warn(`[Stripe] Could not expire"),
 ('Checkout page for a closed order', S, "    if (request.archivedAt || request.refundTxId || CLOSED_STATUSES.has(request.status)) {", "    if (false) {"),
 ('Checkout page for an expired gift', S, "    if (Date.parse(gift.expiresAt) <= Date.now()) {", "    if (false) {"),
 ('Checkout page for a card paid in bitcoin', S, "    if (gift.cardPayment !== 'stripe') return refuse(409, 'not_card_order'", "    if (false) return refuse(409, 'not_card_order'"),
 ('simultaneous clicks make several sessions', S, "    if (inFlight.has(id)) return inFlight.get(id);\n", ""),
 ("the other product's events are not left alone", S, "    if (meta.kind !== KIND) return { status: 200 };\n", ""),
 ('a replayed event asks Stripe again', S, "    if (await dbGet(db, 'SELECT id FROM stripe_events WHERE id = ?', [event.id])) return { status: 200 };\n", ""),
 ('session id from the webhook body not checked', S, "    if (!UUID_RE.test(giftId) || !SESSION_ID_RE.test(sessionId)) {", "    if (!UUID_RE.test(giftId)) {"),
 ('a failed lookup loses the event (answers 200)', S, "Stripe will deliver the event again.`);\n        return { status: 503 };", "Stripe will deliver the event again.`);\n        return { status: 200 };"),
 ('the page hammers Stripe on every poll', S, "        if (now - (lastSync.get(gift.id) || 0) < SYNC_EVERY_MS) return gift;\n", ""),
 ("the page's own check believes an unpaid session", S, "        if (!fetched.ok || !sessionPaysGift(fetched.session, gift, config).ok) return gift;", "        if (!fetched.ok) return gift;"),
 ('postage left out of the Stripe price', S, "    if (gift.shippingEurCents > 0) {", "    if (false) {"),
 ('gift id missing from the session metadata', S, "        ['metadata[satwire_gift]', gift.id],\n", ""),
 ('SATWIRE missing from the card statement', S, "        ['payment_intent_data[statement_descriptor_suffix]', 'SATWIRE'],\n", ""),
 ('payment methods not limited to cards', S, "        ['payment_method_types[0]', 'card'],\n", ""),
 ('webhook answers without Stripe configured', 'routes/webhook.js', "            if (!stripeCard.isConfigured(config)) return res.status(404).end();\n", ""),
 ('Stripe webhook needs the selling switch', 'routes/webhook.js', "            if (!stripeCard.isConfigured(config)) return res.status(404).end();", "            if (!stripeCard.isConfigured(config) || !config.CHRISTMAS_ENABLED) return res.status(404).end();"),
 ('card checkout needs the selling switch', 'routes/christmas.js', "router.post('/order/:token/card-checkout', configured,", "router.post('/order/:token/card-checkout', selling,"),
 ("the recipient's page does not ask Stripe", 'routes/christmas.js', "        if (!found.gift.cardPaidAt) found.gift = await stripeCard.syncCard(db, config, found.gift);\n", ""),
 ("the giver's page does not ask Stripe", 'routes/christmas.js', "            const gift = await stripeCard.syncCard(db, config, found.gift);\n            res.status(200).json(gifts.publicOrderView(gift, found.request));", "            const gift = found.gift;\n            res.status(200).json(gifts.publicOrderView(gift, found.request));"),
 ('a card paid by credit card is also charged in sats', 'routes/christmas.js', "        if (order.cardPayment === 'bitcoin') {", "        if (true) {"),
 ('the bitcoin payment marks a credit-card card as paid', 'gifts.js', "cardPaidAt = CASE WHEN cardPayment = 'bitcoin' THEN COALESCE(cardPaidAt, ?) ELSE cardPaidAt END", "cardPaidAt = COALESCE(cardPaidAt, ?)"),
 ('giver always offered to pay for the card', 'gifts.js', "        canPayCard: gift.cardPayment === 'stripe' && !gift.cardPaidAt\n", "        canPayCard: true\n"),
 ('unpaid card never reported', 'alerts.js', "OR (g.cardPayment = 'stripe' AND g.cardPaidAt IS NULL\n", "OR (g.cardPayment = 'stripe' AND g.cardPaidAt IS NULL AND 1 = 0\n"),
 ('unpaid card reported at once', 'alerts.js', "new Date(Date.now() - CARD_UNPAID_AFTER_MS).toISOString(),", "new Date(Date.now() + 60000).toISOString(),"),
 ('Stripe counts as configured without a signing secret', 'config.js', " && STRIPE_WEBHOOK_SECRET.length >= 16;", ";"),
 # ---------------------------------------------------------------------------------
 # Phase 4: the card, the operator's list, the pages.
 # ---------------------------------------------------------------------------------
 ('giver of a posted card is handed the claim code', 'routes/christmas.js', "            if (gift.cardOption !== 'B') {", "            if (false) {"),
 ('card printable before it is paid for, or after the gift is gone', 'routes/christmas.js', "            if (!gifts.isPrintable(gift, found.request)) {", "            if (false) {"),
 ('a card is printable with its card unpaid', 'gifts.js', "request.status === HELD && !request.archivedAt && !!gift.cardPaidAt;", "request.status === HELD && !request.archivedAt;"),
 ('a card is printable whatever became of the gift', 'gifts.js', "return !!gift && !!request && request.status === HELD && !request.archivedAt && !!gift.cardPaidAt;", "return !!gift && !!request && !request.archivedAt && !!gift.cardPaidAt;"),
 ('the claim code is put in the path of the card link', 'gifts.js', "return `${config.PUBLIC_BASE_URL}/g#${claimCode(giftId, config)}`;", "return `${config.PUBLIC_BASE_URL}/g/${claimCode(giftId, config)}`;"),
 ('print view may be cached', 'routes/christmas.js', "            res.status(200).json({ ...view, qrSvg: qr.toSvg(view.claimUrl, { ecc: 'Q' }) });", "            res.setHeader('Cache-Control', 'public, max-age=300');\n            res.status(200).json({ ...view, qrSvg: qr.toSvg(view.claimUrl, { ecc: 'Q' }) });"),
 ("operator's gift list needs no password", 'routes/admin.js', "    router.get('/gifts', protect, async (req, res) => {", "    router.get('/gifts', async (req, res) => {"),
 ("operator's print view needs no password", 'routes/admin.js', "    router.get('/gifts/:requestId/print', protect, async (req, res) => {", "    router.get('/gifts/:requestId/print', async (req, res) => {"),
 ('"posted" needs no password', 'routes/admin.js', "    router.post('/gifts/:requestId/posted', protect, async (req, res) => {", "    router.post('/gifts/:requestId/posted', async (req, res) => {"),
 ("operator's list carries the claim link", 'routes/admin.js', "                    requestId: g.requestId,\n                    state: gifts.giftState(g, request),", "                    requestId: g.requestId,\n                    claimUrl: gifts.claimUrl(g.id, config),\n                    state: gifts.giftState(g, request),"),
 ("operator's list shows orders nobody paid", 'routes/admin.js', "                 WHERE r.paymentTxId IS NOT NULL OR g.cardPaidAt IS NOT NULL\n", ""),
 ('operator can print a card for a gift that is gone or unpaid', 'routes/admin.js', "            if (!gifts.isPrintable(found.gift, found.request)) {\n                return res.status(409).json({ error: 'This gift cannot be printed", "            if (false) {\n                return res.status(409).json({ error: 'This gift cannot be printed"),
 ('a card can be marked posted before it is paid for', 'routes/admin.js', "                 WHERE id = ? AND cardOption = 'A' AND postedAt IS NULL AND cardPaidAt IS NOT NULL AND heldAt IS NOT NULL`,", "                 WHERE id = ? AND cardOption = 'A' AND postedAt IS NULL`,"),
 ('a print-at-home card can be marked posted', 'routes/admin.js', "            if (gift.cardOption !== 'A') return res.status(409).json({ error: 'This card is printed by its giver; there is nothing to post.' });\n", ""),
 ('"not posted" un-posts a card whose address is cleared', 'routes/admin.js', "WHERE id = ? AND postedAt IS NOT NULL AND shipRedactedAt IS NULL', [gift.id]);", "WHERE id = ? AND postedAt IS NOT NULL', [gift.id]);"),
 ('a posted card is marked "to post"', 'routes/admin.js', "                    toPost: g.cardOption === 'A' && printable && !g.postedAt,", "                    toPost: g.cardOption === 'A' && printable,"),
 ('address of a posted card cleared at once', 'gifts.js', "               (postedAt IS NOT NULL AND postedAt < ?)\n", "               (postedAt IS NOT NULL AND ? IS NOT NULL)\n"),
 ('address cleared of a card still waiting to be posted', 'gifts.js', "               OR (postedAt IS NULL AND requestId IN (SELECT id FROM requests WHERE status = 'refunded' AND refundTxId IS NOT NULL))", "               OR (postedAt IS NULL)"),
 ('posted addresses never cleared', 'cleanup.js', "            await gifts.redactFinishedShipping(db);\n", ""),
 ('no reminder for a card left unposted', 'alerts.js', "OR (g.cardOption = 'A' AND g.postedAt IS NULL AND g.cardPaidAt IS NOT NULL\n", "OR (g.cardOption = 'A' AND g.postedAt IS NULL AND g.cardPaidAt IS NOT NULL AND 1 = 0\n"),
 ('reminder for a card that is posted', 'alerts.js', "OR (g.cardOption = 'A' AND g.postedAt IS NULL AND g.cardPaidAt IS NOT NULL\n", "OR (g.cardOption = 'A' AND g.cardPaidAt IS NOT NULL\n"),
 ('pages served with the product switched off', 'christmas_pages.js', "            if (!on || !fs.existsSync(file)) return res.status(404)", "            if (!fs.existsSync(file)) return res.status(404)"),
 ('the shop served with only the code secret', 'christmas_pages.js', "            const on = page.selling ? config.CHRISTMAS_ENABLED : config.CHRISTMAS_CONFIGURED;", "            const on = config.CHRISTMAS_CONFIGURED;"),
 ('pages for existing gifts need the selling switch', 'christmas_pages.js', "            const on = page.selling ? config.CHRISTMAS_ENABLED : config.CHRISTMAS_CONFIGURED;", "            const on = config.CHRISTMAS_ENABLED;"),
 ('page files served directly', 'christmas_pages.js', "        if (isTemplatePath(req.path)) return res.status(404).type('text/plain').send('Not found');\n", ""),
 ('encoded spellings of the page files not recognised', 'christmas_pages.js', "    for (let i = 0; i < 3; i++) {", "    for (let i = 0; i < 0; i++) {"),
 ('code pages indexable by search engines', 'christmas_pages.js', "            if (!page.indexable) res.setHeader('X-Robots-Tag', 'noindex, nofollow');\n", ""),
 ('code pages send a referrer', 'christmas_pages.js', "            res.setHeader('Referrer-Policy', 'no-referrer');\n", ""),
]
ONLY = os.environ.get('ONLY')  # run just the mutations whose name contains this
caught = missed = 0
for name, f, old, new in M:
    if ONLY and ONLY not in name:
        continue
    shutil.rmtree(MUT, ignore_errors=True)
    shutil.copytree(SRC, f'{MUT}/src')
    os.symlink(NODE_MODULES, f'{MUT}/node_modules')
    p = f'{MUT}/src/{f}'
    s = open(p).read()
    if s.count(old) != 1:
        print(f'  ????  {name}: the text to mutate occurs {s.count(old)} times in {f}'); missed += 1; continue
    open(p, 'w').write(s.replace(old, new))
    env = dict(os.environ, SATWIRE_SRC=f'{MUT}/src', SATWIRE_ROOT=os.path.realpath(os.path.join(SRC, '..', '..')))
    try:
        out = subprocess.run(['node', TEST], capture_output=True, text=True, env=env, timeout=300).stdout
    except subprocess.TimeoutExpired:
        out = 'HARNESS ERROR: timeout'
    fails = [l for l in out.splitlines() if l.startswith('  FAIL')]
    harness = 'HARNESS ERROR' in out
    if fails or harness:
        caught += 1
        first = (fails[0][8:98] if fails else 'harness error')
        print(f'  caught ({len(fails):2d}{"+H" if harness else ""})  {name}  ->  {first}')
    else:
        missed += 1
        print(f'  MISSED       {name}')
shutil.rmtree(MUT, ignore_errors=True)
print(f'\n{caught} of {caught + missed} reintroduced bugs caught, {missed} missed')
sys.exit(0 if missed == 0 else 1)
