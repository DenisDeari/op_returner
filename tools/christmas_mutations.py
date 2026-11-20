#!/usr/bin/env python3
"""Proves the Christmas suite's guards actually fire.

Reintroduces one bug at a time into a COPY of backend/src (under /tmp), runs
~/op_returner_tests/christmas.js against that copy, and checks at least one assertion
fails. Never touches the tree it copies from. See CLAUDE.md, "Prove a guard actually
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
M = [
 ('webhook records a gift as payment_confirmed', 'routes/webhook.js', f"SET status = {PAID}, paymentTxId", "SET status = 'payment_confirmed', paymentTxId"),
 ('self-heal records a gift as payment_confirmed', 'routes/api.js', f"SET status = {PAID}, paymentTxId", "SET status = 'payment_confirmed', paymentTxId"),
 ('lightning records a gift as payment_confirmed', 'lightning.js', f"THEN {PAID} ELSE status END", "THEN 'payment_confirmed' ELSE status END"),
 ('PAID_STATUS_SQL always says payment_confirmed', 'gifts.js', "const PAID_STATUS_SQL = `CASE WHEN giftId IS NOT NULL THEN '${HELD}' ELSE 'payment_confirmed' END`;", "const PAID_STATUS_SQL = `'payment_confirmed'`;"),
 ('stranded report includes held gifts', 'reconcile.js', "           AND refundTxId IS NULL\n           AND NOT (giftId IS NOT NULL AND status = 'gift_held')`,", "           AND refundTxId IS NULL`,"),
 ('alerts treat a held gift as stranded', 'alerts.js', "           AND NOT (giftId IS NOT NULL AND status = 'gift_held')\n", ""),
 ('admin fulfil guard removed', 'routes/admin.js', "            if (request.status === 'gift_held') {\n                return res.status(409).json({ error: 'This is a held gift. It is published", "            if (false) {\n                return res.status(409).json({ error: 'This is a held gift. It is published"),
 ('admin refund guard removed', 'routes/admin.js', "            if (request.status === 'gift_held') {\n                return res.status(409).json({ error: 'This is a held gift. It is returned", "            if (false) {\n                return res.status(409).json({ error: 'This is a held gift. It is returned"),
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
 ('card by credit card accepted before it is built', 'routes/christmas.js', "const CARD_PAYMENTS_AVAILABLE = ['bitcoin'];", "const CARD_PAYMENTS_AVAILABLE = ['bitcoin', 'stripe'];"),
 ('unreadable EUR price priced as zero-cost card', 'routes/christmas.js', "            if (!rate.ok) {\n                return {\n                    ok: false, status: 503,\n                    body: { code: 'rate_unavailable'", "            if (false) {\n                return {\n                    ok: false, status: 503,\n                    body: { code: 'rate_unavailable'"),
 ('selling switch ignored', 'routes/christmas.js', "        if (!config.CHRISTMAS_ENABLED) return res.status(404).json({ error: 'Not found' });", "        if (false) return res.status(404).json({ error: 'Not found' });"),
 ('order link misses not limited', 'routes/christmas.js', "                gate.record();\n                return res.status(404).json({ error: 'Order not found' });", "                return res.status(404).json({ error: 'Order not found' });"),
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
 ('implausible EUR price accepted', 'eur_rate.js', "    if (!Number.isFinite(eur) || eur < MIN_PLAUSIBLE || eur > MAX_PLAUSIBLE) {", "    if (!Number.isFinite(eur)) {"),
 ('builder estimate moved by one vByte', 'op_return_creator.js', "    return Math.ceil(estimatedVBytes);\n}", "    return Math.ceil(estimatedVBytes) + 1;\n}"),
 ('expiry counted from purchase, not from the start date', 'gifts.js', "    const expiresAt = addMonths(redeemableFrom || now, expiryMonths);", "    const expiresAt = addMonths(now, expiryMonths);"),
 ('held gift never stamped', 'gifts.js', "             SET heldAt = COALESCE(heldAt, ?),", "             SET heldAt = heldAt, lang = COALESCE(lang, ?),"),
 ('expired gift raises no alert', 'alerts.js', "               AND (g.id IS NULL OR g.expiresAt < ?)", "               AND (g.id IS NULL OR g.expiresAt < ? AND 1 = 0)"),
 ('reconcile no longer counts held gifts', 'reconcile.js', "         WHERE giftId IS NOT NULL AND status = 'gift_held'\n           AND opReturnTxId IS NULL AND refundTxId IS NULL`,\n        []\n    );\n    const held", "         WHERE giftId IS NOT NULL AND status = 'gift_held' AND 1 = 0\n           AND opReturnTxId IS NULL AND refundTxId IS NULL`,\n        []\n    );\n    const held"),
 ('order view reachable without the secret', 'routes/christmas.js', "        if (!config.CHRISTMAS_CONFIGURED) return res.status(404).json({ error: 'Not found' });", "        if (false) return res.status(404).json({ error: 'Not found' });"),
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
