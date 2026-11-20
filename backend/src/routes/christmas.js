// backend/src/routes/christmas.js
//
// SatWire Christmas: ordering a bitcoin gift card. Mounted at /api/christmas.
//
// A gift is priced, ordered and paid here, and its money is then HELD (gifts.js); later it
// is claimed by its recipient, or locked and taken back by its giver (gift_claims.js).
//
//   GET  /config                    what the page needs to offer a gift
//   POST /quote                     the price of one order, with nothing created
//   POST /gift                      the order: a request row, a gift row, an address or an invoice
//
//   GET  /order/:token              the giver's own view of their order
//   POST /order/:token/lock         stop the gift from being claimed
//   POST /order/:token/unlock
//   POST /order/:token/take-back    { destination }  the gift goes back to its giver
//   POST /order/:token/card-checkout   a Stripe Checkout page for the card (stripe_card.js)
//   GET  /order/:token/print        what a print-at-home card shows, claim link and QR included
//
//   GET  /claim/:code               the recipient's view: what the card is worth, and its state
//   POST /claim/:code               { method: 'onchain', address } | { method: 'lightning', destination }
//
// Only the first three sell something and need CHRISTMAS_ENABLED. Everything about a gift
// that already exists needs only the code secret, so switching the product off never
// strands a card that has been posted.
//
// THE ORDER OF THINGS IN POST /gift IS THE POINT, and it is the order routes/api.js keeps
// for an ordinary request:
//
//   1. validate everything that decides the price or the payout      (gifts.validateOrder)
//   2. fix the price, for the costliest way the gift could be claimed (gift_pricing.quote)
//   3. Lightning only: see that the treasury can cover it             (lightning.canFund)
//   4. the rate limit — only now, so a refused order costs the caller nothing
//   5. write the rows
//   6. and only then show an address or an invoice
//
// Nothing a customer can pay exists before step 6, and no step after 1 reads the request
// body again.

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { dbRun } = require('../db_utils');
const gifts = require('../gifts');
const giftClaims = require('../gift_claims');
const giftPricing = require('../gift_pricing');
const stripeCard = require('../stripe_card');
const qr = require('../qr');
const eurRate = require('../eur_rate');
const lightning = require('../lightning');
const notifier = require('../notifier');
const events = require('../request_events');
const httpHygiene = require('../http_hygiene');
const { withinLimit, sweepRateLimit, readPayloadLimits } = require('./api');

// The card can be paid by credit card only while Stripe is configured — the key AND this
// service's own webhook secret (config.js). Otherwise such an order is refused BEFORE
// anything is created: a gift whose card can never be paid for must not take the giver's
// bitcoin.
function cardPaymentsAvailable(config) {
    return stripeCard.isConfigured(config) ? ['bitcoin', 'stripe'] : ['bitcoin'];
}

function createChristmasRouter(db, rootNode, config, requestQueue) {
    const router = express.Router();

    // Every answer here is about one person's order or a price that moves. Never cached.
    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    });

    // Selling a NEW gift needs the switch on. The same 404 as an unknown path, so a
    // product that is switched off is not advertised by its own refusals.
    const selling = (req, res, next) => {
        if (!config.CHRISTMAS_ENABLED) return res.status(404).json({ error: 'Not found' });
        next();
    };
    // Looking at an order that EXISTS needs only the secret: a gift sold yesterday must
    // stay reachable when the product is switched off today.
    const configured = (req, res, next) => {
        if (!config.CHRISTMAS_CONFIGURED) return res.status(404).json({ error: 'Not found' });
        next();
    };

    // The same limits an ordinary order is held to, in a bucket of its own: creating a
    // gift burns a wallet index and registers two webhooks exactly as an order does.
    const intakeRateLimit = new Map(); // ip -> [timestamps]
    const INTAKE_WINDOWS = [
        { ms: 60 * 60 * 1000, max: config.INTAKE_MAX_PER_HOUR, label: 'hour' },
        { ms: 24 * 60 * 60 * 1000, max: config.INTAKE_MAX_PER_DAY, label: 'day' },
    ];
    setInterval(() => sweepRateLimit(intakeRateLimit, 24 * 60 * 60 * 1000), 60 * 60 * 1000).unref?.();

    // Order links that do not exist. A link is 128 bits and cannot be guessed, so this is
    // not what protects an order; it stops the lookup being free to hammer. Per client
    // address, never global — a global counter would let anyone lock every giver out.
    const orderMissRateLimit = new Map();
    const ORDER_MISS_WINDOWS = [{ ms: 10 * 60 * 1000, max: 30, label: '10 minutes' }];
    setInterval(() => sweepRateLimit(orderMissRateLimit, 10 * 60 * 1000), 10 * 60 * 1000).unref?.();

    /**
     * Steps 1 and 2: validate, then price. Shared by /quote and /gift so the price a giver
     * is shown and the price they are charged come from one function.
     *
     * @returns {Promise<{ok: true, order, quote, eurPerBtc} | {ok: false, status, body}>}
     */
    async function prepare(body) {
        const limits = await readPayloadLimits(db);
        const checked = gifts.validateOrder(body, config, limits);
        if (!checked.ok) {
            return { ok: false, status: checked.status, body: { error: checked.error, ...(checked.code ? { code: checked.code } : {}) } };
        }
        const order = checked.order;

        if (!cardPaymentsAvailable(config).includes(order.cardPayment)) {
            return {
                ok: false, status: 503,
                body: { code: 'card_payment_unavailable', error: 'Paying for the card by credit card is not available right now. You can pay everything in bitcoin.' },
            };
        }

        let cardSats = 0;
        let eurPerBtc = null;
        if (order.cardPayment === 'bitcoin') {
            // The server's own rate, fixed into this quote. A rate we cannot read is a
            // refusal, never a guess.
            const rate = await eurRate.getEurPerBtc(config);
            if (!rate.ok) {
                return {
                    ok: false, status: 503,
                    body: { code: 'rate_unavailable', error: 'The card cannot be priced in bitcoin right now. Please try again in a few minutes.' },
                };
            }
            eurPerBtc = rate.eurPerBtc;
            cardSats = giftPricing.eurCentsToSats(order.cardEurCents + order.shippingEurCents, eurPerBtc);
        }

        const quote = giftPricing.quote({
            giftSats: order.giftSats,
            messageBytes: order.messageBytes,
            feeRate: order.feeRate,
            paidOver: order.paymentMethod,
            cardSats,
        }, config);
        return { ok: true, order, quote, eurPerBtc };
    }

    function breakdown(order, quote, eurPerBtc) {
        return {
            giftSats: quote.giftSats,
            reserveSats: quote.reserveSats,
            cardSats: quote.cardSats,
            requiredAmountSatoshis: quote.requiredAmountSatoshis,
            feeRate: quote.feeRate,
            cardEurCents: order.cardEurCents,
            shippingEurCents: order.shippingEurCents,
            eurPerBtc,
        };
    }

    router.get('/config', selling, async (req, res) => {
        try {
            const rate = await eurRate.getEurPerBtc(config);
            res.status(200).json({
                minSats: config.GIFT_MIN_SATS,
                maxSats: config.GIFT_MAX_SATS,
                messageMaxChars: config.GIFT_MESSAGE_MAX_CHARS,
                expiryMonths: config.GIFT_EXPIRY_MONTHS,
                maxHoldDays: Math.floor(config.GIFT_MAX_HOLD_MS / 86400000),
                cardEurCents: config.GIFT_CARD_EUR_CENTS,
                shippingEurCents: config.GIFT_SHIPPING_EUR_CENTS,
                shipCountries: config.GIFT_SHIP_COUNTRIES,
                motifs: config.GIFT_MOTIFS,
                minFeeRate: config.MIN_FEE_RATE,
                maxFeeRate: config.MAX_FEE_RATE,
                defaultFeeRate: config.DEFAULT_FEE_RATE,
                cardPayments: cardPaymentsAvailable(config),
                lightning: await lightning.isOffered(db, rootNode, config),
                // For the page's preview only. A quote is priced from the server's own read.
                eurPerBtc: rate.ok ? rate.eurPerBtc : null,
            });
        } catch (error) {
            console.error('[Christmas] /config failed:', error.message);
            res.status(500).json({ error: 'Could not load the gift settings.' });
        }
    });

    router.post('/quote', selling, async (req, res) => {
        try {
            const prepared = await prepare(req.body);
            if (!prepared.ok) return res.status(prepared.status).json(prepared.body);
            const { order, quote, eurPerBtc } = prepared;
            res.status(200).json({
                ...breakdown(order, quote, eurPerBtc),
                paymentMethod: order.paymentMethod,
                redeemableFrom: order.redeemableFrom,
                expiresAt: order.expiresAt,
            });
        } catch (error) {
            console.error('[Christmas] /quote failed:', error.message);
            res.status(500).json({ error: 'Could not price this gift.' });
        }
    });

    router.post('/gift', selling, async (req, res) => {
        // Held from the treasury check until the invoice exists — see lightning.js acquireIntakeLock.
        let releaseLightningIntake = null;
        try {
            const prepared = await prepare(req.body);
            if (!prepared.ok) return res.status(prepared.status).json(prepared.body);
            const { order, quote, eurPerBtc } = prepared;
            const wantsLightning = order.paymentMethod === lightning.LIGHTNING;

            // Step 3. A Lightning payment leaves no UTXO, so if this gift is later claimed
            // on-chain the TREASURY pays it out, gift included. It has to be seen holding
            // that — on top of every other open promise — before an invoice exists.
            if (wantsLightning) {
                if (!config.LIGHTNING_ENABLED) {
                    return res.status(503).json({ code: 'lightning_unavailable', error: 'Lightning payments are not available right now. Please pay on-chain.' });
                }
                releaseLightningIntake = await lightning.acquireIntakeLock();
                const funding = await lightning.canFund(db, rootNode, config, quote.treasuryCost, {
                    feeRate: quote.feeRate,
                    ceiling: config.GIFT_TREASURY_MAX_SPEND_SATS,
                });
                if (!funding.ok) {
                    console.warn(`[Christmas] Lightning refused for a ${order.giftSats}-sat gift (${funding.reason}): ${funding.detail}`);
                    if (funding.reason === 'treasury_low') {
                        notifier.notifyLightningRefused({ detail: `Christmas gift of ${order.giftSats} sats — ${funding.detail}` }, config);
                    }
                    return res.status(503).json({
                        code: 'lightning_unavailable',
                        error: 'A gift of this size cannot be paid over Lightning right now. Please pay on-chain.',
                    });
                }
            }

            // Step 4.
            const ip = httpHygiene.clientIp(req);
            const gate = withinLimit(intakeRateLimit, ip, INTAKE_WINDOWS);
            if (!gate.ok) {
                console.warn(`[Christmas] Intake rate limit hit for ${ip}: over ${gate.window.max} per ${gate.window.label}.`);
                return res.status(429).json({
                    error: `Too many orders created. The limit is ${gate.window.max} per ${gate.window.label}. Please try again later.`,
                });
            }

            // Step 5. The request row first — it carries giftId from its own INSERT, so
            // from this moment a payment to it can only ever be held (queue.js).
            const giftId = uuidv4();
            const result = await requestQueue.add(
                order.message, null, order.feeRate, 0, db, rootNode, config, 'text',
                wantsLightning ? lightning.LIGHTNING : undefined,
                { id: giftId, giftSats: order.giftSats, requiredAmountSatoshis: quote.requiredAmountSatoshis }
            );
            gate.record();
            const requestId = result.newRequestId;

            const token = gifts.orderToken(giftId, config);
            const ship = order.shipping || {};
            try {
                await dbRun(
                    db,
                    `INSERT INTO gifts (
                        id, requestId, createdAt, claimHash, orderTokenHash,
                        cardOption, motif, lang,
                        giftSats, reserveSats, cardSats, cardEurCents, shippingEurCents, eurPerBtc,
                        cardPayment, redeemableFrom, expiresAt,
                        shipName, shipLine1, shipLine2, shipPostcode, shipCity, shipCountry
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        giftId, requestId, new Date().toISOString(),
                        gifts.hashCode(gifts.claimCode(giftId, config)), gifts.hashCode(token),
                        order.cardOption, order.motif, order.lang,
                        quote.giftSats, quote.reserveSats, quote.cardSats, order.cardEurCents, order.shippingEurCents, eurPerBtc,
                        order.cardPayment, order.redeemableFrom, order.expiresAt,
                        ship.name ?? null, ship.line1 ?? null, ship.line2 || null, ship.postcode ?? null, ship.city ?? null, ship.country ?? null,
                    ]
                );
            } catch (insertError) {
                // The request row exists and its index is spent, but without its gift row
                // the order can be neither claimed nor returned. Nobody has been shown an
                // address or an invoice yet, so it is closed here with every money guard.
                console.error(`[Christmas] Could not write the gift row for ${requestId}: ${insertError.message}`);
                await dbRun(
                    db,
                    `UPDATE requests SET archivedAt = ?, archivedReason = 'gift_record_failed'
                     WHERE id = ? AND archivedAt IS NULL AND paymentTxId IS NULL AND paymentReceivedSatoshis IS NULL
                       AND opReturnTxId IS NULL AND refundTxId IS NULL`,
                    [new Date().toISOString(), requestId]
                );
                return res.status(500).json({ error: 'Could not create the gift order.' });
            }

            // A gift is never on the wall. queue.js already wrote isPublic = 0 by name and
            // wall.js refuses any row with a giftId; this clears the two columns consent is
            // actually read from, so no path through an inherited default is left.
            await dbRun(db, 'UPDATE requests SET isPublic = 0, publicAt = NULL, publicSource = NULL WHERE id = ?', [requestId]);

            events.record(db, requestId, events.KINDS.GIFT_ORDERED,
                `gift ${quote.giftSats} sats + reserve ${quote.reserveSats} + card ${quote.cardSats} = ${quote.requiredAmountSatoshis} sats; `
                + `${order.messageBytes} bytes, ${quote.feeRate} sat/vB, card ${order.cardOption} paid by ${order.cardPayment}, `
                + `redeemable ${order.redeemableFrom || 'at once'} until ${order.expiresAt}${wantsLightning ? ', Lightning' : ''}`);

            const answer = {
                giftId,
                orderToken: token,
                requestId,
                paymentMethod: wantsLightning ? lightning.LIGHTNING : 'onchain',
                ...breakdown(order, quote, eurPerBtc),
                redeemableFrom: order.redeemableFrom,
                expiresAt: order.expiresAt,
            };
            const notice = {
                requestId,
                message: order.message,
                requiredAmountSatoshis: quote.requiredAmountSatoshis,
                giftSats: quote.giftSats,
                cardOption: order.cardOption,
                cardPayment: order.cardPayment,
            };

            // Step 6.
            if (wantsLightning) {
                const invoice = await lightning.createInvoice(config, {
                    amountSat: quote.requiredAmountSatoshis,
                    description: `SatWire gift ${requestId.slice(0, 8)}`,
                    externalId: requestId,
                    expirySeconds: config.LN_INVOICE_EXPIRY_SECONDS,
                });
                if (!invoice.ok) {
                    console.error(`[Christmas] phoenixd would not create an invoice for ${requestId}: ${invoice.reason}`);
                    await dbRun(
                        db,
                        `UPDATE requests SET archivedAt = ?, archivedReason = 'lightning_invoice_failed'
                         WHERE id = ? AND archivedAt IS NULL AND paymentTxId IS NULL AND opReturnTxId IS NULL AND refundTxId IS NULL`,
                        [new Date().toISOString(), requestId]
                    );
                    return res.status(503).json({ code: 'lightning_unavailable', error: 'Lightning payments are not available right now. Please pay on-chain.' });
                }
                const expiresAt = new Date(Date.now() + config.LN_INVOICE_EXPIRY_SECONDS * 1000).toISOString();
                await dbRun(
                    db,
                    'UPDATE requests SET lnPaymentHash = ?, lnInvoice = ?, lnInvoiceExpiresAt = ? WHERE id = ?',
                    [invoice.paymentHash, invoice.invoice, expiresAt, requestId]
                );
                events.record(db, requestId, events.KINDS.LIGHTNING_INVOICE, `invoice ${invoice.paymentHash}, expires ${expiresAt}`);
                notifier.notifyGiftOrder({ ...notice, paymentMethod: lightning.LIGHTNING }, config);
                return res.status(201).json({ ...answer, invoice: invoice.invoice, invoiceExpiresAt: expiresAt });
            }

            const webhookManager = require('../webhook_manager');
            const hookId = await webhookManager.registerWebhook(result.address, config);
            if (hookId) {
                await dbRun(db, 'UPDATE requests SET blockcypherHookId = ? WHERE id = ?', [hookId, requestId]);
                events.record(db, requestId, events.KINDS.WEBHOOKS_REGISTERED, hookId);
            }
            notifier.notifyGiftOrder({ ...notice, paymentMethod: null }, config);
            return res.status(201).json({ ...answer, address: result.address });
        } catch (error) {
            console.error('[Christmas] /gift failed:', error);
            res.status(500).json({ error: 'Could not create the gift order.' });
        } finally {
            if (releaseLightningIntake) releaseLightningIntake();
        }
    });

    /**
     * The giver's view of their order. The link is the capability; every refusal — a
     * malformed link, an unknown one — is the same 404.
     *
     * Read-only. Payment is noticed by the paths that already do that for every order:
     * the BlockCypher webhook, phoenixd's webhook, the reconcile pass, and the giver's
     * own page polling GET /api/request-status/:requestId, which runs the chain check.
     */
    router.get('/order/:token', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            // A card paid by credit card whose webhook never arrived: ask Stripe (at most
            // once every 20 seconds per gift, and never an error for the page).
            const gift = await stripeCard.syncCard(db, config, found.gift);
            res.status(200).json(gifts.publicOrderView(gift, found.request));
        } catch (error) {
            console.error('[Christmas] /order failed:', error.message);
            res.status(500).json({ error: 'Could not load the order.' });
        }
    });

    /** Finds the giver's order for a link, counting misses. Answers the refusal itself. */
    async function orderFor(req, res) {
        const ip = httpHygiene.clientIp(req);
        const gate = withinLimit(orderMissRateLimit, ip, ORDER_MISS_WINDOWS);
        if (!gate.ok) {
            res.setHeader('Retry-After', '600');
            res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            return null;
        }
        const found = await gifts.findByOrderToken(db, req.params.token);
        if (!found) {
            gate.record();
            res.status(404).json({ error: 'Order not found' });
            return null;
        }
        return found;
    }

    /** Turns a gift_claims.js answer into a response. */
    function answer(res, result, okStatus = 200) {
        if (result.ok) {
            const { ok, ...body } = result;
            // "checking" means the outcome is with the operator: accepted, not finished.
            return res.status(body.state === 'checking' ? 202 : okStatus).json(body);
        }
        const body = { error: result.error, code: result.code };
        if (result.needsConfirmation) body.needsConfirmation = result.needsConfirmation;
        return res.status(result.status || 400).json(body);
    }

    router.post('/order/:token/lock', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            answer(res, await giftClaims.lock(db, found));
        } catch (error) {
            console.error('[Christmas] lock failed:', error.message);
            res.status(500).json({ error: 'Could not lock the gift.' });
        }
    });

    router.post('/order/:token/unlock', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            answer(res, await giftClaims.unlock(db, found));
        } catch (error) {
            console.error('[Christmas] unlock failed:', error.message);
            res.status(500).json({ error: 'Could not unlock the gift.' });
        }
    });

    // Taking a gift back moves money, and a Lightning return waits for phoenixd — up to two
    // minutes. Per client address, so one giver hammering the button cannot queue payments.
    const moveRateLimit = new Map();
    const MOVE_WINDOWS = [{ ms: 60 * 60 * 1000, max: 20, label: 'hour' }];
    setInterval(() => sweepRateLimit(moveRateLimit, 60 * 60 * 1000), 60 * 60 * 1000).unref?.();

    router.post('/order/:token/take-back', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            const gate = withinLimit(moveRateLimit, httpHygiene.clientIp(req), MOVE_WINDOWS);
            if (!gate.ok) return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            gate.record();
            const body = req.body || {};
            answer(res, await giftClaims.takeBack(db, rootNode, config, found, body.destination ?? body.address));
        } catch (error) {
            console.error('[Christmas] take-back failed:', error.message);
            res.status(500).json({ error: 'Could not return the gift.' });
        }
    });

    /**
     * The giver pays for the card by credit card: answers with the URL of a Stripe
     * Checkout page for exactly this card's price. The bitcoin for the gift is a separate
     * payment, in either order; the gift can be claimed once both are in.
     */
    router.post('/order/:token/card-checkout', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            const gate = withinLimit(moveRateLimit, httpHygiene.clientIp(req), MOVE_WINDOWS);
            if (!gate.ok) return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            gate.record();
            answer(res, await stripeCard.startCheckout(db, config, found));
        } catch (error) {
            console.error('[Christmas] card checkout failed:', error.message);
            res.status(500).json({ error: 'Could not start the card payment.' });
        }
    });

    /**
     * What a print-at-home card shows: the message, the motif, and the claim link with its
     * QR code. This is the one place a claim code is handed to anyone but an operator, and
     * only to the giver of an option-B card whose gift can actually be redeemed: both
     * parts paid, not yet claimed, not taken back. An option-A card is printed and posted
     * by us; its giver never needs the code.
     */
    router.get('/order/:token/print', configured, async (req, res) => {
        try {
            const found = await orderFor(req, res);
            if (!found) return;
            const gift = await stripeCard.syncCard(db, config, found.gift);
            if (gift.cardOption !== 'B') {
                return res.status(409).json({ code: 'posted_card', error: 'This card is printed and posted by us.' });
            }
            if (!gifts.isPrintable(gift, found.request)) {
                return res.status(409).json({
                    code: 'not_printable',
                    error: 'The card can be printed once the gift and the card are paid for, and until the gift is redeemed or taken back.',
                });
            }
            const view = gifts.printView(gift, found.request, config);
            res.status(200).json({ ...view, qrSvg: qr.toSvg(view.claimUrl, { ecc: 'Q' }) });
        } catch (error) {
            console.error('[Christmas] print view failed:', error.message);
            res.status(500).json({ error: 'Could not load the card.' });
        }
    });

    // Claim codes that do not exist. As with order links, the code's 128 bits are what
    // protect a gift; this only stops guessing from being free. Per client address.
    const claimMissRateLimit = new Map();
    const CLAIM_MISS_WINDOWS = [{ ms: 10 * 60 * 1000, max: 10, label: '10 minutes' }];
    setInterval(() => sweepRateLimit(claimMissRateLimit, 10 * 60 * 1000), 10 * 60 * 1000).unref?.();

    /**
     * Finds the gift for a claim code. Every refusal is the same 404 — a malformed code, an
     * unknown one, an order link used as a claim code, and a gift that was never paid.
     */
    async function giftFor(req, res) {
        const ip = httpHygiene.clientIp(req);
        const gate = withinLimit(claimMissRateLimit, ip, CLAIM_MISS_WINDOWS);
        if (!gate.ok) {
            res.setHeader('Retry-After', '600');
            res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            return null;
        }
        const found = await giftClaims.findByClaimCode(db, req.params.code);
        if (!found) {
            gate.record();
            res.status(404).json({ error: 'Gift not found' });
            return null;
        }
        // A recipient must not be turned away because a webhook went missing: if the card
        // was paid by credit card and we have not heard, ask Stripe before answering.
        if (!found.gift.cardPaidAt) found.gift = await stripeCard.syncCard(db, config, found.gift);
        return found;
    }

    router.get('/claim/:code', configured, async (req, res) => {
        try {
            const found = await giftFor(req, res);
            if (!found) return;
            const lightningAvailable = found.request.status === gifts.HELD
                ? await giftClaims.lightningCanPay(config, found.gift.giftSats)
                : false;
            res.status(200).json(giftClaims.publicClaimView(found.gift, found.request, { lightningAvailable }));
        } catch (error) {
            console.error('[Christmas] claim view failed:', error.message);
            res.status(500).json({ error: 'Could not load the gift.' });
        }
    });

    router.post('/claim/:code', configured, async (req, res) => {
        try {
            const found = await giftFor(req, res);
            if (!found) return;
            const gate = withinLimit(moveRateLimit, httpHygiene.clientIp(req), MOVE_WINDOWS);
            if (!gate.ok) return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            gate.record();

            const body = req.body || {};
            if (body.method === 'onchain') {
                return answer(res, await giftClaims.claimOnchain(db, rootNode, config, found, body.address));
            }
            if (body.method === 'lightning') {
                return answer(res, await giftClaims.claimLightning(db, rootNode, config, found, body.destination));
            }
            return res.status(400).json({ error: "method must be 'onchain' or 'lightning'.", code: 'bad_request' });
        } catch (error) {
            console.error('[Christmas] claim failed:', error.message);
            res.status(500).json({ error: 'Could not redeem the gift.' });
        }
    });

    return router;
}

module.exports = createChristmasRouter;
module.exports.cardPaymentsAvailable = cardPaymentsAvailable;
