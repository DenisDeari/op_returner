// backend/src/routes/api.js
const express = require('express');
const axios = require('axios');
const bitcoin = require('bitcoinjs-lib');
const { dbGet, dbRun } = require('../db_utils');
const { fulfillRequest, deleteRequest } = require('../request_service');
const notifier = require('../notifier');
const txSizing = require('../tx_sizing');
const events = require('../request_events');
const wall = require('../wall');
const wallVotes = require('../wall_votes');
const qr = require('../qr');
const payload = require('../payload');
const httpHygiene = require('../http_hygiene');
const counters = require('../counters');
const lightning = require('../lightning');
const gifts = require('../gifts');
const { getPrice } = require('../wallet_scan');

/**
 * Validates the economic parameters of a request BEFORE a payment address is issued.
 *
 * This ordering is the whole point: these values used to be accepted unchecked and
 * only validated when the transaction was broadcast — by which time the customer had
 * already paid. A sub-dust `amountToSend` produced a non-standard transaction that
 * relays rejected, leaving the money collected and the message unpublished.
 *
 * @returns {string|null} an error message, or null if the parameters are acceptable
 */
function validateRequestParams({ targetAddress, feeRate, amountToSend }, config) {
    // --- feeRate ---
    if (feeRate !== undefined && feeRate !== null) {
        if (!Number.isInteger(feeRate)) {
            return 'feeRate must be an integer number of sats/vByte.';
        }
        if (feeRate < config.MIN_FEE_RATE || feeRate > config.MAX_FEE_RATE) {
            return `feeRate must be between ${config.MIN_FEE_RATE} and ${config.MAX_FEE_RATE} sats/vByte.`;
        }
    }

    // --- targetAddress ---
    // The script is kept, not just checked: the dust limit below depends on which kind
    // of output this address produces.
    let targetScript = null;
    if (targetAddress !== undefined && targetAddress !== null && targetAddress !== '') {
        if (typeof targetAddress !== 'string') {
            return 'targetAddress must be a string.';
        }
        try {
            targetScript = bitcoin.address.toOutputScript(targetAddress, config.NETWORK);
        } catch {
            return 'targetAddress is not a valid Bitcoin address for this network.';
        }
    }

    // --- amountToSend ---
    if (amountToSend !== undefined && amountToSend !== null && amountToSend !== 0) {
        if (!Number.isInteger(amountToSend) || amountToSend < 0) {
            return 'amountToSend must be a non-negative integer number of satoshis.';
        }
        if (amountToSend > 0 && !targetScript) {
            return 'amountToSend requires a targetAddress to send it to.';
        }
        // The dust limit is a property of the recipient's script type, not one constant.
        // 546 clears a P2PKH output but not a P2WSH one, and on 2026-08-06 four orders
        // paying 548 sats to a P2WSH address were quoted, paid, and only then rejected by
        // the network as dust. Measure against the address the customer actually gave.
        const minAmountToSend = txSizing.dustLimitForScript(targetScript, config);
        if (amountToSend > 0 && amountToSend < minAmountToSend) {
            return `amountToSend must be 0 or at least ${minAmountToSend} sats for this address type. Below that the output is treated as dust and rejected by the network.`;
        }
        if (amountToSend > config.MAX_AMOUNT_TO_SEND_SATS) {
            return `amountToSend exceeds the maximum of ${config.MAX_AMOUNT_TO_SEND_SATS} sats.`;
        }
    }

    return null;
}

/**
 * The fields GET /request-status/:requestId may return.
 *
 * This endpoint is public — `optionalApiKey` lets any caller through — and the request id
 * is therefore a bearer capability. It used to answer with `{ ...row }` over a
 * `SELECT *`, which handed anyone holding that id the wallet's `derivationPath` and
 * `index` (the seed's structure), the raw signed `opReturnTxHex`, the BlockCypher hook id,
 * and the payer's `refundAddress`.
 *
 * A whitelist rather than a blacklist, so a column added later is private by default. That
 * matters immediately: `hiddenByAdmin` is a moderation judgement about a customer's words
 * and would otherwise have become publicly readable the moment the column existed, with no
 * code written to expose it.
 */
const PUBLIC_REQUEST_FIELDS = [
    // payloadKind belongs with `message`: without it the caller cannot tell whether that
    // string is text or base64 image bytes, and the customer's own status view has to
    // render their image back to them.
    'id', 'status', 'createdAt', 'message', 'payloadKind',
    'address', 'requiredAmountSatoshis',
    'targetAddress', 'amountToSend', 'feeRate',
    'paymentTxId', 'paymentReceivedSatoshis', 'paymentConfirmationCount', 'paymentConfirmedAt',
    'opReturnTxId', 'opReturnConfirmedAt', 'opReturnBlockHeight',
    'failureReason', 'attemptCount',
    'refundTxId', 'refundedAt', 'refundFailureReason',
    'userFeedback', 'userFeedbackAt',
    // The customer's own choice, so they can see it was recorded. `hiddenByAdmin` is
    // deliberately absent — see above.
    'isPublic', 'publicAt',
    'archivedAt', 'archivedReason',
    // Lightning. The invoice is what the customer pays, so it is theirs to see; the
    // refund address is one they typed in themselves.
    'paymentMethod', 'lnInvoice', 'lnInvoiceExpiresAt', 'lnRefundAddress',
];

function publicRequestView(row, config) {
    const view = {};
    for (const field of PUBLIC_REQUEST_FIELDS) {
        if (row[field] !== undefined) view[field] = row[field];
    }
    if (lightning.isLightningRow(row)) {
        // A Lightning order still derives an on-chain address — the schema requires one
        // and it keeps the index sequence unbroken — but nothing watches it: no webhook is
        // registered and no poll looks at it. Handing it to the customer invites a payment
        // that nobody would ever see. The amount and invoice are what they pay.
        delete view.address;
        view.lightningRefund = lightning.refundState(row, config);
        // The code, not the sentence. A treasury failure names the treasury address and
        // its balance ("holds 3101 spendable sats… Top it up"), and a refund failure
        // carries phoenixd's or a stranger's LNURL server's own words — operator material,
        // and the latter would turn this endpoint into a probe of what phoenixd can reach.
        const code = (reason) => (reason ? String(reason).split(':')[0] : reason);
        if (view.failureReason !== undefined) view.failureReason = code(view.failureReason);
        if (view.refundFailureReason !== undefined) view.refundFailureReason = code(view.refundFailureReason);
    }
    return view;
}

// clientIp now lives in http_hygiene.js — the admin auth throttle needs the same answer,
// and two copies of "who is this" is how one limiter ends up bucketing differently from
// the other. Aliased here so the call sites below read unchanged.
const clientIp = httpHygiene.clientIp;

/**
 * Sliding-window counter shared by the intake and feedback limiters.
 *
 * `store` maps ip -> [timestamps]. Timestamps older than the longest window are dropped
 * on read, so the map self-prunes on the addresses that are actually active; the periodic
 * sweep handles the ones that go quiet.
 */
function withinLimit(store, ip, windows) {
    const now = Date.now();
    const longest = Math.max(...windows.map((w) => w.ms));
    const stamps = (store.get(ip) || []).filter((t) => t > now - longest);
    for (const w of windows) {
        if (stamps.filter((t) => t > now - w.ms).length >= w.max) {
            store.set(ip, stamps);
            return { ok: false, window: w };
        }
    }
    store.set(ip, stamps);
    return { ok: true, record: () => store.set(ip, [...stamps, now]) };
}

function sweepRateLimit(store, maxAgeMs) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [ip, stamps] of store) {
        const recent = stamps.filter((t) => t > cutoff);
        if (recent.length === 0) store.delete(ip);
        else store.set(ip, recent);
    }
}

/**
 * The two payload ceilings, both measured in ON-CHAIN bytes.
 *
 * Read together and from one place so the intake guard and the limits endpoint the
 * frontend budgets against can never quote different numbers — a customer whose encoder
 * was told 4000 and whose order is refused at 2000 has been given a broken product.
 *
 * The fallbacks match database.js's seeds. They are only reached if the settings row is
 * missing, which on a healthy database it never is.
 */
async function readPayloadLimits(db) {
    const [text, image] = await Promise.all([
        dbGet(db, "SELECT value FROM system_settings WHERE key = 'max_payload_size'"),
        dbGet(db, "SELECT value FROM system_settings WHERE key = 'max_image_payload_size'"),
    ]);
    const parse = (row, fallback) => {
        const n = row ? parseInt(row.value, 10) : NaN;
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return {
        maxTextBytes: parse(text, 1000),
        maxImageBytes: parse(image, 2000),
    };
}

// Cache for self-heal checks to prevent API spam
const selfHealCache = {};
const CACHE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const CACHE_ENTRY_MAX_AGE_MS = 5 * 60 * 1000;

setInterval(() => {
    const now = Date.now();
    let cleaned = 0;
    for (const key of Object.keys(selfHealCache)) {
        if (now - selfHealCache[key] > CACHE_ENTRY_MAX_AGE_MS) {
            delete selfHealCache[key];
            cleaned++;
        }
    }
    if (cleaned > 0) {
        console.log(`[SelfHeal] Cleaned ${cleaned} stale cache entries`);
    }
}, CACHE_CLEANUP_INTERVAL_MS);

function createApiRouter(db, rootNode, config, requestQueue) {
    const router = express.Router();

    // --- Optional API Key Middleware ---
    // If X-API-Key header is provided, validate it. Otherwise allow through (public access).
    const optionalApiKey = (req, res, next) => {
        const apiKey = req.headers['x-api-key'];
        if (apiKey) {
            if (!config.API_KEY || apiKey !== config.API_KEY) {
                return res.status(401).json({ error: 'Invalid API key' });
            }
        }
        next();
    };

    // --- Public Endpoints ---
    router.get('/health', (req, res) => {
        res.status(200).json({ status: 'OK', timestamp: new Date().toISOString() });
    });

    router.get('/config/limits', async (req, res) => {
        try {
            const limits = await readPayloadLimits(db);
            const lightningOffered = await lightning.isOffered(db, rootNode, config);
            res.json({
                maxPayloadSize: limits.maxTextBytes,
                // What the client-side image encoder targets. Zero would be a coherent way
                // to say "images are off", and the frontend hides the button on it.
                maxImagePayloadSize: limits.maxImageBytes,
                // The frontend mirrors the quote arithmetic to preview a cost and to run
                // its sat-budget search. Sending these rather than hardcoding them a
                // second time removes one of the two places that could drift.
                serviceFeeSats: config.SERVICE_FEE_SATS,
                minFeeRate: config.MIN_FEE_RATE,
                maxFeeRate: config.MAX_FEE_RATE,
                // Whether to offer Lightning: it is configured, phoenixd answers, and the
                // treasury has room for a typical order (lightning.isOffered, cached 30s).
                // A particular order is still decided at intake, which refuses it with
                // code 'lightning_unavailable' and the page falls back to on-chain.
                lightning: lightningOffered,
            });
        } catch (error) {
            console.error('Error fetching payload limits:', error.message);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // Public BTC reference price for displaying an approximate fiat figure beside sat quotes.
    // Reuses wallet_scan's 5-minute cached lookup; kept off /config/limits so a slow price
    // source can never delay composer initialization or Lightning availability.
    router.get('/price', async (req, res) => {
        try {
            const price = await getPrice();
            res.set('Cache-Control', 'public, max-age=300');
            res.json({
                usd: Number.isFinite(price?.usd) ? price.usd : null,
                eur: Number.isFinite(price?.eur) ? price.eur : null,
            });
        } catch {
            res.json({ usd: null, eur: null });
        }
    });

    // Current Bitcoin chain tip height for showing live Proof-of-Work confirmation depth on
    // /m/<txid> keepsake pages. Esplora-only (never touches BlockCypher), 60-second cache,
    // coalesced in-flight, and fails gracefully to { height: null }.
    let tipCache = null;
    let tipInFlight = null;
    async function fetchTipHeight() {
        const TTL = 60 * 1000;
        if (tipCache && Date.now() - tipCache.at < TTL) return tipCache.height;
        if (tipInFlight) return tipInFlight;

        tipInFlight = (async () => {
            for (const url of [
                'https://mempool.space/api/blocks/tip/height',
                'https://blockstream.info/api/blocks/tip/height',
            ]) {
                try {
                    const r = await axios.get(url, { timeout: 5000, responseType: 'text' });
                    const n = Number.parseInt(String(r.data).trim(), 10);
                    if (Number.isInteger(n) && n > 0) {
                        tipCache = { at: Date.now(), height: n };
                        return n;
                    }
                } catch { /* try next host */ }
            }
            return tipCache ? tipCache.height : null;
        })().finally(() => {
            tipInFlight = null;
        });
        return tipInFlight;
    }

    router.get('/tip-height', async (req, res) => {
        const height = await fetchTipHeight();
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ height });
    });

    /**
     * POST /api/beacon — records that one named, allowlisted thing happened.
     *
     * The two client-side events in the funnel: the payment panel was opened, and the
     * address was copied. Both are invisible server-side, and together they are the
     * difference between "they never got as far as paying" and "they had the address in
     * their clipboard and still walked away" — the question 24 unpaid orders pose.
     *
     * WHAT IT DELIBERATELY DOES NOT DO. It stores no identifier: not the IP, not a cookie,
     * not the request id, not a session, not the user agent. The body is read for exactly
     * one field, that field must be one of three known strings, and everything else is
     * discarded unread. The IP is used for the rate-limit bucket and never leaves memory.
     * See src/counters.js — this is a tally, not analytics about people.
     *
     * ITS OWN BUCKET, not the intake limiter's. Sharing that one would let a visitor who
     * merely opened the payment panel a few times lock themselves out of placing an order,
     * which is precisely backwards. The limit here is generous because a false 429 costs a
     * count that does not matter; it exists only so the table cannot be hammered.
     *
     * Answers 204 to everything, including a rejection. A beacon has no failure the client
     * can act on, and a distinguishable error is one more thing for a page to branch on.
     */
    router.post('/beacon', (req, res) => {
        try {
            const name = String((req.body || {}).event || '');
            if (counters.isKnownEvent(name) && name !== counters.EVENTS.HOME_VIEW) {
                const gate = withinLimit(beaconRateLimit, clientIp(req), BEACON_WINDOWS);
                if (gate.ok) {
                    gate.record();
                    counters.bump(name);
                }
            }
        } catch { /* a counter must never fail a request */ }
        return res.status(204).end();
    });

    /**
     * GET /api/wall?limit=50 — the messages customers chose to show publicly.
     *
     * Public, unauthenticated, and the only endpoint that serves one stranger's words to
     * another. The query and the reasoning behind every term in it live in wall.js.
     *
     * Not rate limited, deliberately. The intake limiter exists to bound permanent wallet
     * -index burn and BlockCypher webhook allowance; sharing its bucket would let a
     * visitor who merely loaded the homepage lock themselves out of creating an order.
     * This endpoint burns nothing: it is a cached read of at most 100 indexed rows and
     * never touches the chain. The 10-second cache is the bound.
     */
    router.get('/wall', async (req, res) => {
        try {
            const { messages, cachedAt } = await wall.listPublicMessages(db, req.query.limit);
            // Public and cached, so let the browser and Cloudflare hold it too.
            res.setHeader('Cache-Control', 'public, max-age=10');
            // cachedAt is a HEADER, not a body field. In the body it changed every 10
            // seconds even when the wall itself had not, so Express's ETag differed on
            // every request and each open tab re-downloaded the whole listing once a
            // minute forever. Out here the JSON is byte-identical while nothing is
            // published, the ETag matches, and the poll costs a 304.
            res.setHeader('X-Wall-Cached-At', cachedAt);
            res.status(200).json({ messages });
        } catch (error) {
            console.error('Error building the public wall:', error.message);
            res.status(500).json({ error: 'Could not load the wall.' });
        }
    });

    /**
     * GET /api/wall/payload/:opReturnTxId — the bytes of one published image.
     *
     * Serves the DECODED image, not base64, with a Content-Type from our own closed enum.
     * That is a third fewer bytes on the wire than base64 and it lets the browser cache it
     * as an ordinary image — which is the entire point: the listing used to inline every
     * payload, so a page of 50 images was over a megabyte of JSON on every homepage visit,
     * unauthenticated and uncompressed.
     *
     * It is also a better security posture than the `data:` URL it replaces. The media type
     * is set here, server-side, from the same allowlist that validated the bytes at intake;
     * the frontend no longer builds a URL out of customer-supplied content at all.
     *
     * The guard is wall.findPublicPayload, which runs the LISTING'S OWN predicate. A row
     * the wall would not mention cannot have its bytes served either — hidden, archived,
     * withdrawn, redacted or never public.
     *
     * Every refusal is an identical 404. Distinguishing "no such transaction" from "hidden
     * by the operator" would turn this into an oracle for exactly the moderation decisions
     * that are nobody's business.
     */
    router.get('/wall/payload/:opReturnTxId', async (req, res) => {
        try {
            const found = await wall.findPublicPayload(db, req.params.opReturnTxId);
            if (!found) {
                return res.status(404).json({ error: 'Not found.' });
            }

            res.setHeader('Content-Type', found.kind);
            // The bytes for a given transaction id can never change — the transaction is on
            // the chain. Immutable, and long, so a returning visitor never refetches.
            res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
            // Never let the browser second-guess the type we just set. Without this a
            // payload that somehow slipped past intake could be sniffed as something
            // active; with it, the declared type is the only one in play.
            res.setHeader('X-Content-Type-Options', 'nosniff');
            // Belt and braces: rendered inline as an image, never treated as a document.
            res.setHeader('Content-Disposition', 'inline');
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
            res.status(200).send(found.bytes);
        } catch (error) {
            console.error('[API] Wall payload failed:', error.message);
            res.status(500).json({ error: 'Could not load that image.' });
        }
    });

    /**
     * POST   /api/wall/:opReturnTxId/vote — upvote one wall message.
     * DELETE /api/wall/:opReturnTxId/vote — take that upvote back.
     *
     * Free, anonymous, one per client address per message; see wall_votes.js for what is
     * stored (a keyed hash, never the address) and why. Answers { votes, voted }.
     *
     * Three guards, cheapest first:
     *   - the `X-SatWire-Vote: 1` header. There is no CORS on this origin, so a custom header
     *     cannot be sent cross-site without a preflight that fails; a plain <form> on some
     *     other page therefore cannot cast votes with a visitor's address.
     *   - its own per-address rate limit, separate from intake and beacons for the same reason
     *     those two are separate from each other: clicking hearts must never cost somebody the
     *     ability to place an order. Each accepted vote is an fsync on the money paths' handle.
     *   - the wall's own predicate (wall.WALL_EXISTS_SQL), so a hidden, withdrawn or redacted
     *     message cannot be voted on — with the same 404 as a txid that was never ours.
     */
    const voteRateLimit = new Map(); // ip -> [timestamps]
    const VOTE_WINDOWS = [
        { ms: 10 * 60 * 1000, max: 30, label: '10 minutes' },
        { ms: 60 * 60 * 1000, max: 100, label: 'hour' },
    ];
    setInterval(() => sweepRateLimit(voteRateLimit, 60 * 60 * 1000), 60 * 60 * 1000).unref?.();

    const handleVote = (up) => async (req, res) => {
        if (req.get('X-SatWire-Vote') !== '1') {
            return res.status(400).json({ error: 'Missing vote header.' });
        }
        const ip = clientIp(req);
        const gate = withinLimit(voteRateLimit, ip, VOTE_WINDOWS);
        if (!gate.ok) {
            res.setHeader('Retry-After', String(Math.ceil(gate.window.ms / 1000)));
            return res.status(429).json({ error: `Too many votes. Try again in a few minutes.` });
        }
        // Counted before the lookup, refusals included: a 404 is still a query on the
        // shared handle, and a caller probing txids should run out like anybody else.
        gate.record();
        try {
            const result = await wallVotes.castVote(db, req.params.opReturnTxId, ip, up);
            if (!result) return res.status(404).json({ error: 'Not found.' });
            // The count moved, so the cached page is wrong; drop it rather than serve a
            // stale number to the next visitor for up to CACHE_MS.
            if (result.changed) wall.invalidate();
            res.setHeader('Cache-Control', 'no-store');
            return res.status(200).json({ votes: result.votes, voted: result.voted });
        } catch (error) {
            console.error('[API] Wall vote failed:', error.message);
            return res.status(500).json({ error: 'Could not record that vote.' });
        }
    };
    router.post('/wall/:opReturnTxId/vote', handleVote(true));
    router.delete('/wall/:opReturnTxId/vote', handleVote(false));

    /**
     * GET /api/payment-qr.svg?requestId=… — a scannable BIP21 code for an open order.
     *
     * Deliberately NOT modelled on the admin /api/admin/wallet/qr.svg, which accepts an
     * arbitrary `?address=` matching a loose shape check. That is safe only because it
     * sits behind requireAdmin. Copied to a public route it would be two things we must
     * not ship: an open QR generator serving codes from satwire.io, and an address oracle
     * — anyone could test candidate addresses against our wallet and cluster the seed.
     *
     * So: the request id only, which the customer already holds, and the address, amount
     * and label all come from the row. A caller-supplied amount would let someone hand a
     * victim a correct-address/wrong-amount code, and a short payment never satisfies the
     * `>= requiredAmountSatoshis` check — the order would simply never fulfil. A
     * caller-supplied label is text the payer's wallet displays at signing time.
     *
     * Pure DB read plus a CPU render. No chain lookup: this is fetched on every render of
     * a pending order, and the BlockCypher quota belongs to the webhooks.
     */
    router.get('/payment-qr.svg', async (req, res) => {
        const requestId = String(req.query.requestId || '').trim();
        try {
            if (!requestId) {
                return res.status(400).json({ error: 'A requestId is required.' });
            }

            const row = await dbGet(
                db,
                `SELECT id, address, requiredAmountSatoshis, status, archivedAt, webhooksRetiredAt,
                        paymentMethod, lnInvoice, lnInvoiceExpiresAt
                 FROM requests WHERE id = ?`,
                [requestId]
            );
            if (!row) {
                return res.status(404).json({ error: 'Request not found.' });
            }

            // A Lightning order's code is its invoice, uppercased: BOLT11 is
            // case-insensitive and an all-caps string fits QR's alphanumeric mode, which
            // makes a smaller, easier-to-scan code. Same refusals, for the same reason —
            // never draw a payable code for something that can no longer be paid.
            if (lightning.isLightningRow(row)) {
                if (row.archivedAt || !(Date.parse(row.lnInvoiceExpiresAt || '') > Date.now())) {
                    return res.status(410).json({ error: 'This request is no longer open for payment.' });
                }
                if (row.status !== 'pending_payment' || !row.lnInvoice) {
                    return res.status(409).json({ error: 'This request is not awaiting payment.' });
                }
                const lnUri = `lightning:${row.lnInvoice}`.toUpperCase();
                const lnSvg = qr.toSvg(lnUri, { scale: req.query.scale, maxLength: 1200 });
                res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
                res.setHeader('Cache-Control', 'public, max-age=300');
                res.setHeader('X-Payment-Uri', lnUri);
                return res.send(lnSvg);
            }

            // Never render a payable code for an address nothing is watching.
            //
            // Both guards are needed and they fire at different times. Webhooks are
            // retired at 62 hours; archiving happens at 7 days. In the 4.4 days between,
            // the row still reads 'pending_payment' with archivedAt NULL, and the only
            // thing that would notice a payment is the customer's own status polling —
            // which requires the customer to still have the tab open. A QR code is
            // precisely the artifact you hand to somebody else to pay, and that person is
            // not the one whose browser is polling.
            if (row.archivedAt || row.webhooksRetiredAt) {
                return res.status(410).json({ error: 'This request is no longer open for payment.' });
            }
            if (row.status !== 'pending_payment' && row.status !== 'payment_detected') {
                return res.status(409).json({ error: 'This request is not awaiting payment.' });
            }

            const uri = qr.buildPaymentUri(row.address, {
                amountSats: row.requiredAmountSatoshis,
                label: 'SatWire',
            });
            // toSvg clamps scale itself (2..20), so the query value can pass straight in.
            const svg = qr.toSvg(uri, { scale: req.query.scale });

            res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
            // Immutable for a given request: the address and amount never change once
            // quoted. Served as an <img src>, so without this it is re-rendered on every
            // repaint — the endpoint would be its own amplifier.
            res.setHeader('Cache-Control', 'public, max-age=300');
            res.setHeader('X-Payment-Uri', uri);
            res.send(svg);
        } catch (error) {
            // Fixed string, unlike the admin route, which interpolates error.message. On a
            // public endpoint that leaks internals; the detail goes to the log instead.
            console.error(`[API] Payment QR failed for ${requestId}:`, error.message);
            res.status(500).json({ error: 'Could not draw the QR code.' });
        }
    });

    // Intake throttling. Creating a request permanently burns a wallet index and
    // registers two BlockCypher webhooks, and rows are archived rather than deleted, so
    // nothing else bounds this table. See the note in config.js for how the limits were
    // sized. Counted only once a request is about to be created — a caller who merely
    // fails validation has cost us nothing and should keep getting real error messages.
    // Beacon bucket. Separate from intake and feedback on purpose — see POST /beacon.
    // HOME_VIEW is excluded from the endpoint entirely: it is counted server-side in
    // server.js, where it cannot be forged by anything that is not actually a page render.
    const beaconRateLimit = new Map(); // ip -> [timestamps]
    const BEACON_WINDOW_MS = 60 * 60 * 1000;
    const BEACON_WINDOWS = [{ ms: BEACON_WINDOW_MS, max: 120, label: 'hour' }];
    setInterval(() => sweepRateLimit(beaconRateLimit, BEACON_WINDOW_MS), BEACON_WINDOW_MS).unref?.();

    const intakeRateLimit = new Map(); // ip -> [timestamps]
    const INTAKE_WINDOWS = [
        { ms: 60 * 60 * 1000, max: config.INTAKE_MAX_PER_HOUR, label: 'hour' },
        { ms: 24 * 60 * 60 * 1000, max: config.INTAKE_MAX_PER_DAY, label: 'day' },
    ];
    setInterval(() => sweepRateLimit(intakeRateLimit, 24 * 60 * 60 * 1000), 60 * 60 * 1000).unref?.();

    // --- Authenticated Endpoints ---
    router.post('/message-request', optionalApiKey, async (req, res) => {
        const { message, targetAddress, feeRate, amountToSend, isPublic, payloadKind, paymentMethod } = req.body;
        // Held from the treasury check until the invoice exists — see acquireIntakeLock.
        let releaseLightningIntake = null;

        try {
            const limits = await readPayloadLimits(db);

            // payload.validate is the guard, not an inline byteLength check. It is the
            // only place that knows a `message` may be base64 standing in for image bytes,
            // and it returns the ON-CHAIN byte count — the number the quote is built from
            // a few lines below, and therefore the number that has to be checked here,
            // before an address is issued.
            //
            // It also refuses a non-string rather than letting Buffer.byteLength throw a
            // TypeError, which would surface as a 500 for what is plainly a 400.
            const payloadCheck = payload.validate(message, payloadKind, limits);
            if (!payloadCheck.ok) {
                return res.status(400).json({ error: payloadCheck.error });
            }

            // Reject economically impossible requests before quoting a payment address,
            // so we never take money for a transaction we cannot broadcast.
            const paramError = validateRequestParams({ targetAddress, feeRate, amountToSend }, config);
            if (paramError) {
                console.log(`[API] Rejected message-request at intake: ${paramError}`);
                return res.status(400).json({ error: paramError });
            }

            // Deliberately NOT in validateRequestParams. That function guards the money:
            // everything it checks changes the transaction or the quote, and it runs before
            // an address is issued for exactly that reason. Wall visibility changes neither
            // — it cannot make a transaction unbroadcastable — so mixing it in would blur
            // what that guard is for. Type-checked here instead, and rejected rather than
            // coerced: `"false"` and `0` are things a caller might send meaning "no", and
            // quietly reading either as truthy would publish someone's words against their
            // intent.
            if (isPublic !== undefined && isPublic !== null && typeof isPublic !== 'boolean') {
                return res.status(400).json({ error: 'isPublic must be true or false.' });
            }
            const wantsPublic = isPublic === true;

            // Rejected rather than defaulted when it is anything but the two known
            // values: an unrecognised method silently becoming on-chain would quote an
            // address to someone who asked for an invoice.
            if (paymentMethod !== undefined && paymentMethod !== null
                && paymentMethod !== 'onchain' && paymentMethod !== lightning.LIGHTNING) {
                return res.status(400).json({ error: "paymentMethod must be 'onchain' or 'lightning'." });
            }
            const wantsLightning = paymentMethod === lightning.LIGHTNING;

            // NEVER TAKE MONEY FOR A TRANSACTION WE CANNOT BROADCAST — the Lightning
            // version. An on-chain order pays for its own transaction out of the UTXO the
            // customer sends; a Lightning order is paid for by the treasury, so the
            // treasury has to be seen holding the money BEFORE an invoice exists. Checked
            // here with the rest of the economics, ahead of the rate limiter, so a refusal
            // costs the customer nothing and they can simply pay on-chain instead.
            if (wantsLightning) {
                if (!config.LIGHTNING_ENABLED) {
                    return res.status(503).json({ code: 'lightning_unavailable', error: 'Lightning payments are not available right now. Please pay on-chain.' });
                }
                const q = lightning.quote({ messageBytes: payloadCheck.bytes, targetAddress: targetAddress || null, feeRate, amountToSend }, config);
                releaseLightningIntake = await lightning.acquireIntakeLock();
                const funding = await lightning.canFund(db, rootNode, config, q.treasuryCost, { feeRate: q.feeRate });
                if (!funding.ok) {
                    console.warn(`[API] Lightning refused at intake (${funding.reason}): ${funding.detail}`);
                    if (funding.reason === 'treasury_low') {
                        notifier.notifyLightningRefused({ detail: funding.detail }, config);
                    }
                    return res.status(503).json({
                        code: 'lightning_unavailable',
                        error: funding.reason === 'over_ceiling'
                            ? 'This order is too large to pay over Lightning. Please pay on-chain.'
                            : 'Lightning payments are not available for this order right now. Please pay on-chain.',
                    });
                }
            }

            // Throttled here, after validation and immediately before anything is
            // consumed. A caller presenting a valid API key is the operator or the
            // internal service and is exempt.
            const authenticated = !!(req.headers['x-api-key'] && config.API_KEY
                && req.headers['x-api-key'] === config.API_KEY);
            let recordIntake = null;
            if (!authenticated) {
                const ip = clientIp(req);
                const gate = withinLimit(intakeRateLimit, ip, INTAKE_WINDOWS);
                if (!gate.ok) {
                    console.warn(`[API] Intake rate limit hit for ${ip}: over ${gate.window.max} per ${gate.window.label}.`);
                    return res.status(429).json({
                        error: `Too many requests created. The limit is ${gate.window.max} per ${gate.window.label}. Please try again later.`,
                    });
                }
                recordIntake = gate.record;
            }

            const result = await requestQueue.add(message, targetAddress, feeRate, amountToSend, db, rootNode, config, payloadCheck.kind,
                wantsLightning ? lightning.LIGHTNING : undefined);
            if (recordIntake) recordIntake();

            // Immediately after the INSERT and BEFORE registerWebhook, which awaits two
            // network calls with a deliberate 5-second sleep between them
            // (webhook_manager.js). Writing the customer's choice on the far side of that
            // await would leave a 5-10 second window in which a crash or a restart loses
            // it silently — the order still completes, the message still publishes, and it
            // simply never appears on the wall, with nothing to reconcile against.
            //
            // Kept out of queue.js rather than threaded through its 7-argument positional
            // signature: the INSERT there is the only one in the tree and every other
            // caller of it is a money path. A separate UPDATE keeps this feature entirely
            // outside the quoting code.
            // Written on BOTH branches, never only on opt-in. The production database
            // carries a legacy `isPublic INTEGER DEFAULT 1` column that our migration
            // cannot redefine (see wall.js), and queue.js's INSERT does not name the
            // column — so a row is born isPublic = 1. Setting it only when the customer
            // says yes would publish everyone who said no.
            await dbRun(
                db,
                'UPDATE requests SET isPublic = ?, publicAt = ?, publicSource = ? WHERE id = ?',
                [
                    wantsPublic ? 1 : 0,
                    wantsPublic ? new Date().toISOString() : null,
                    wantsPublic ? 'customer' : null,
                    result.newRequestId,
                ]
            );
            if (wantsPublic) {
                events.record(db, result.newRequestId, events.KINDS.WALL_OPT_IN, 'customer chose to show this on the wall');
            }

            // payloadCheck.bytes, not the length of `message`: for an image the latter is
            // the base64 string, so the event log would record a number a third larger
            // than what went on chain and disagree with what the customer was charged.
            events.record(db, result.newRequestId, events.KINDS.CREATED, `${payloadCheck.bytes} bytes ${payloadCheck.kind}, ${feeRate || config.DEFAULT_FEE_RATE} sat/vB, quote ${result.requiredAmountSatoshis} sats${targetAddress ? `, recipient ${targetAddress}` : ''}${wantsLightning ? ', Lightning' : ''}`);

            if (wantsLightning) {
                // No BlockCypher webhooks: nothing will ever be paid to this row's derived
                // address. phoenixd tells us about the payment instead (webhook.js).
                const invoice = await lightning.createInvoice(config, {
                    amountSat: result.requiredAmountSatoshis,
                    description: `SatWire ${result.newRequestId.slice(0, 8)}`,
                    externalId: result.newRequestId,
                    expirySeconds: config.LN_INVOICE_EXPIRY_SECONDS,
                });
                if (!invoice.ok) {
                    // The row exists and its index is spent, but it can never be paid.
                    // Archived with every money guard, so it is nobody's problem later.
                    console.error(`[API] phoenixd would not create an invoice for ${result.newRequestId}: ${invoice.reason}`);
                    await dbRun(
                        db,
                        `UPDATE requests SET archivedAt = ?, archivedReason = 'lightning_invoice_failed'
                         WHERE id = ? AND archivedAt IS NULL AND paymentTxId IS NULL AND opReturnTxId IS NULL AND refundTxId IS NULL`,
                        [new Date().toISOString(), result.newRequestId]
                    );
                    return res.status(503).json({ code: 'lightning_unavailable', error: 'Lightning payments are not available right now. Please pay on-chain.' });
                }
                const expiresAt = new Date(Date.now() + config.LN_INVOICE_EXPIRY_SECONDS * 1000).toISOString();
                await dbRun(
                    db,
                    'UPDATE requests SET lnPaymentHash = ?, lnInvoice = ?, lnInvoiceExpiresAt = ? WHERE id = ?',
                    [invoice.paymentHash, invoice.invoice, expiresAt, result.newRequestId]
                );
                events.record(db, result.newRequestId, events.KINDS.LIGHTNING_INVOICE, `invoice ${invoice.paymentHash}, expires ${expiresAt}`);

                notifier.notifyNewOrder({
                    requestId: result.newRequestId,
                    message,
                    payloadKind: payloadCheck.kind,
                    requiredAmountSatoshis: result.requiredAmountSatoshis,
                    targetAddress,
                    paymentMethod: lightning.LIGHTNING,
                }, config);

                return res.status(201).json({
                    requestId: result.newRequestId,
                    paymentMethod: lightning.LIGHTNING,
                    invoice: invoice.invoice,
                    invoiceExpiresAt: expiresAt,
                    requiredAmountSatoshis: result.requiredAmountSatoshis,
                    isPublic: wantsPublic,
                    message: 'Pay the Lightning invoice to embed your message.',
                });
            }

            const webhookManager = require('../webhook_manager');
            const hookId = await webhookManager.registerWebhook(result.address, config);
            if (hookId) {
                db.run('UPDATE requests SET blockcypherHookId = ? WHERE id = ?', [hookId, result.newRequestId]);
                console.log(`Successfully updated hook ID ${hookId} for request ${result.newRequestId}`);
                events.record(db, result.newRequestId, events.KINDS.WEBHOOKS_REGISTERED, hookId);
            }

            // Fire-and-forget: a notification problem must never affect the order.
            // payloadKind goes with the message — notifier.js renders an image payload as
            // a description rather than 200 characters of base64.
            notifier.notifyNewOrder({
                requestId: result.newRequestId,
                message,
                payloadKind: payloadCheck.kind,
                requiredAmountSatoshis: result.requiredAmountSatoshis,
                targetAddress,
                // Spelled out rather than omitted, even though NULL is exactly what
                // queue.js wrote and what notifier.js reads as on-chain: every lifecycle
                // notification names the method now, and operator_view.js checks each call
                // site passes it. An omission here would be indistinguishable from the bug.
                paymentMethod: null,
            }, config);

            res.status(201).json({
                requestId: result.newRequestId,
                address: result.address,
                requiredAmountSatoshis: result.requiredAmountSatoshis,
                // Echoed back so the caller can confirm what was actually recorded rather
                // than assuming its own request body was honoured.
                isPublic: wantsPublic,
                message: "Send the specified amount to the address to embed your message."
            });
        } catch (error) {
            console.error(`Error in /api/message-request:`, error);
            res.status(500).json({ error: "Failed to process message request." });
        } finally {
            if (releaseLightningIntake) releaseLightningIntake();
        }
    });

    router.get('/request-status/:requestId', optionalApiKey, async (req, res) => {
        const { requestId } = req.params;
        try {
            const row = await dbGet(db, "SELECT * FROM requests WHERE id = ?", [requestId]);

            if (!row) {
                return res.status(404).json({ error: 'Request not found' });
            }

            // An archived order must never be presentable as payable. `status` is left
            // untouched by archiving, so without this the response would hand back
            // `pending_payment` together with the payment address of an order nobody is
            // watching any more — inviting a payment into a dead address. Reporting a
            // distinct status also removes the PAY button on already-open tabs with no
            // frontend deploy, because the button only renders for known live statuses.
            //
            // The address and the amount are withheld for the same reason.
            if (row.archivedAt) {
                // An archived request is USUALLY dead — but not always. An operator can
                // force-fulfil one (routes/admin.js, with a second confirmation), and the
                // refund pass deliberately still covers archived rows. Withholding the
                // outcome here left a customer whose withdrawn order was published, or
                // refunded, staring at "Cancelled" forever with no way to learn either.
                //
                // The address and the amount stay withheld — those are what this branch
                // exists to suppress, so the order can never be presented as payable.
                return res.status(200).json({
                    id: row.id,
                    status: 'archived',
                    archivedAt: row.archivedAt,
                    archivedReason: row.archivedReason,
                    createdAt: row.createdAt,
                    message: row.message,
                    // Hand-built rather than run through publicRequestView, so this list
                    // has to name payloadKind itself — without it the customer's own
                    // archived image renders as a wall of base64.
                    payloadKind: row.payloadKind,
                    opReturnTxId: row.opReturnTxId,
                    opReturnConfirmedAt: row.opReturnConfirmedAt,
                    refundTxId: row.refundTxId,
                    // A Lightning order withdrawn and THEN paid — a code scanned before the
                    // cancel — holds the customer's money with no way to publish it. The
                    // page needs to know so it can ask where to send it back.
                    paymentMethod: row.paymentMethod,
                    lnRefundAddress: row.lnRefundAddress,
                    lightningRefund: lightning.refundState(row, config),
                    error: row.opReturnTxId
                        ? 'This request was withdrawn, but it had already been paid and was published.'
                        : row.refundTxId
                            ? 'This request was cancelled and your payment was refunded.'
                            : (row.paymentTxId && lightning.isLightningRow(row))
                                ? 'This request was withdrawn, but your Lightning payment arrived anyway. Tell us where to send it back.'
                                : row.paymentTxId
                                    // On-chain money that arrived after the order closed. The
                                    // operator was alerted (cleanup.js recordUnexpectedPayment)
                                    // and refunds it by hand. Never "create a new one": that
                                    // invites a second payment.
                                    ? 'A payment arrived for this request after it was closed. The operator has been alerted and will refund it.'
                                : row.archivedReason === 'lightning_invoice_expired'
                                    ? 'The Lightning invoice expired without being paid. Please create a new request.'
                                    : row.archivedReason === 'cancelled_by_customer'
                                ? 'This request was cancelled.'
                                : 'This request expired without payment. Please create a new one.',
                });
            }

            // Self-Healing: Check blockchain if pending and older than 15s
            const ageInSeconds = (new Date() - new Date(row.createdAt)) / 1000;
            const now = Date.now();
            const lastCheck = selfHealCache[requestId] || 0;
            const shouldCheck = (now - lastCheck) > 30000;

            // A Lightning order's payment is a question for phoenixd, not BlockCypher, and
            // the answer is local and instant — so it is asked on the poll itself rather
            // than after 15 seconds. checkInvoice records it and starts publishing; this
            // handler only re-reads the row it changed.
            if (lightning.isLightningRow(row)) {
                if (row.status === 'pending_payment' && !row.paymentTxId && config.LIGHTNING_CONFIGURED) {
                    const checked = await lightning.checkInvoiceThrottled(db, row, config, {
                        onPaid: (fresh) => fulfillRequest(fresh, db, rootNode, config),
                    });
                    if (checked.recorded || checked.state === 'expired') {
                        const fresh = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
                        if (fresh && fresh.archivedAt) {
                            return res.status(200).json({
                                id: fresh.id, status: 'archived', archivedAt: fresh.archivedAt,
                                archivedReason: fresh.archivedReason, createdAt: fresh.createdAt,
                                message: fresh.message, payloadKind: fresh.payloadKind,
                                paymentMethod: fresh.paymentMethod,
                                error: 'The Lightning invoice expired without being paid. Please create a new request.',
                            });
                        }
                        if (fresh) Object.assign(row, fresh);
                    }
                }
            } else if ((row.status === 'pending_payment' || row.status === 'payment_detected') && ageInSeconds > 15 && shouldCheck) {
                selfHealCache[requestId] = now;
                try {
                    const apiUrl = `${config.BLOCKCYPHER_API_BASE}/addrs/${row.address}/full?token=${config.BLOCKCYPHER_TOKEN}&limit=5`;
                    const response = await axios.get(apiUrl);
                    const data = response.data;

                    let foundTx = null;
                    let foundValue = null;
                    if (data.txs) {
                        for (const tx of data.txs) {
                            for (const output of tx.outputs) {
                                if (output.addresses && output.addresses.includes(row.address)) {
                                    if (output.value >= row.requiredAmountSatoshis) {
                                        foundTx = tx;
                                        foundValue = output.value;
                                        break;
                                    }
                                }
                            }
                            if (foundTx) break;
                        }
                    }

                    if (foundTx) {
                        const confirmations = foundTx.confirmations || 0;
                        const txHash = foundTx.hash;
                        // Capture the payer so this request stays refundable if it fails.
                        const payerAddress = foundTx.inputs?.find(i => i.addresses?.length)?.addresses?.[0] || null;

                        if (confirmations >= 1 && row.status !== 'payment_confirmed') {
                            console.log(`[Self-Heal] Confirmed payment found for ${requestId}: ${txHash}`);
                            // 'gift_held' for a Christmas gift, decided by the row — the
                            // same string routes/webhook.js uses. See gifts.PAID_STATUS_SQL.
                            const healed = await dbRun(
                                db,
                                `UPDATE requests
                                 SET status = ${gifts.PAID_STATUS_SQL}, paymentTxId = ?, paymentReceivedSatoshis = ?,
                                     paymentConfirmationCount = ?, paymentConfirmedAt = ?,
                                     refundAddress = COALESCE(refundAddress, ?)
                                 WHERE id = ? AND status IN ('pending_payment', 'payment_detected')`,
                                [txHash, foundValue, confirmations, new Date().toISOString(), payerAddress, requestId]
                            );

                            if (gifts.isGiftRow(row)) {
                                // A gift is held until it is claimed. Nothing is published
                                // from here, now or by the reconcile pass.
                                if (healed.changes === 1) {
                                    await gifts.onHeld(db, row, config, { paidSats: foundValue });
                                }
                                const held = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
                                if (held) Object.assign(row, held);
                                return res.status(200).json(publicRequestView(row, config));
                            }

                            const updatedRow = {
                                ...row,
                                status: 'payment_confirmed',
                                paymentTxId: txHash,
                                paymentReceivedSatoshis: foundValue,
                                refundAddress: row.refundAddress || payerAddress,
                            };
                            fulfillRequest(updatedRow, db, rootNode, config).then(result => {
                                if (result.success) {
                                    console.log(`[Self-Heal] OP_RETURN successful for ${requestId}: ${result.opReturnTxId}`);
                                } else {
                                    console.log(`[Self-Heal] OP_RETURN failed for ${requestId}: ${result.error}`);
                                }
                            });
                            row.status = 'processing_op_return';
                        } else if (confirmations === 0 && row.status === 'pending_payment') {
                            console.log(`[Self-Heal] Unconfirmed payment detected for ${requestId}: ${txHash}`);
                            await dbRun(db, "UPDATE requests SET status = 'payment_detected', paymentTxId = ? WHERE id = ?", [txHash, requestId]);
                            row.status = 'payment_detected';
                        }
                    }
                } catch (apiError) {
                    if (apiError.response && apiError.response.status === 429) {
                        console.warn(`[Self-Heal] Rate limit hit for ${requestId}. Backing off.`);
                        selfHealCache[requestId] = now + 60000;
                    }
                }
            }

            const responseBody = publicRequestView(row, config);
            if (row.status === 'op_return_failed' && config.SUPPORT_EMAIL) {
                responseBody.supportEmail = config.SUPPORT_EMAIL;
            }
            res.status(200).json(responseBody);
        } catch (error) {
            console.error(`Error in /api/request-status/${requestId}:`, error);
            res.status(500).json({ error: 'Failed to retrieve request status' });
        }
    });

    // --- Customer feedback on a failed request ---------------------------
    // When a request does not succeed the customer has no way to reach the operator
    // beyond a support email. This lets them leave a note directly against the request,
    // which the admin panel surfaces.
    //
    // Public endpoint, so it is deliberately narrow: only for requests that genuinely
    // failed, size-capped, and rate limited per IP.
    const FEEDBACK_ALLOWED_STATUSES = ['op_return_failed', 'refund_failed', 'refund_processing', 'refunded'];
    const feedbackRateLimit = new Map(); // ip -> [timestamps]
    const FEEDBACK_WINDOW_MS = 60 * 60 * 1000;
    const FEEDBACK_MAX_PER_WINDOW = 10;

    const FEEDBACK_WINDOWS = [{ ms: FEEDBACK_WINDOW_MS, max: FEEDBACK_MAX_PER_WINDOW, label: 'hour' }];

    setInterval(() => sweepRateLimit(feedbackRateLimit, FEEDBACK_WINDOW_MS), FEEDBACK_WINDOW_MS).unref?.();

    router.post('/request/:requestId/feedback', async (req, res) => {
        const { requestId } = req.params;
        const { message: feedback } = req.body || {};

        try {
            if (typeof feedback !== 'string' || !feedback.trim()) {
                return res.status(400).json({ error: 'A feedback message is required.' });
            }
            const trimmed = feedback.trim();
            if (Buffer.byteLength(trimmed, 'utf8') > config.USER_FEEDBACK_MAX_BYTES) {
                return res.status(400).json({ error: `Feedback must be under ${config.USER_FEEDBACK_MAX_BYTES} bytes.` });
            }

            const ip = clientIp(req);
            const gate = withinLimit(feedbackRateLimit, ip, FEEDBACK_WINDOWS);
            if (!gate.ok) {
                return res.status(429).json({ error: 'Too many feedback submissions. Please try again later.' });
            }

            const row = await dbGet(db, 'SELECT id, status FROM requests WHERE id = ?', [requestId]);
            if (!row) {
                return res.status(404).json({ error: 'Request not found.' });
            }
            if (!FEEDBACK_ALLOWED_STATUSES.includes(row.status)) {
                return res.status(409).json({ error: 'Feedback can only be left on a request that did not succeed.' });
            }

            await dbRun(
                db,
                'UPDATE requests SET userFeedback = ?, userFeedbackAt = ? WHERE id = ?',
                [trimmed, new Date().toISOString(), requestId]
            );

            gate.record();

            events.record(db, requestId, events.KINDS.FEEDBACK, trimmed);
            console.log(`[API] Customer feedback recorded for failed request ${requestId} (${trimmed.length} chars).`);
            notifier.notifyCustomerMessage({ requestId, feedback: trimmed }, config);
            res.status(200).json({ success: true, message: 'Thank you — your message has been sent to the operator.' });
        } catch (error) {
            console.error(`Error saving feedback for ${requestId}:`, error);
            res.status(500).json({ error: 'Failed to save feedback.' });
        }
    });

    /**
     * POST /api/request/:requestId/lightning-refund  { address: "name@wallet.com" }
     *
     * Where a failed Lightning order's money goes back to. A Lightning payment leaves no
     * payer address anywhere we can read it, so the customer has to tell us — and they
     * are only asked once their order has failed for good (lightning.refundState).
     *
     * The request id is the bearer capability here, as it is for every per-order endpoint:
     * whoever holds it is the person who placed the order. The address can be replaced
     * only while no refund has gone out and the last attempt definitely failed; an
     * attempt whose outcome is unknown is the operator's, never the form's.
     *
     * The refund is attempted immediately, so the answer says whether it went through.
     */
    const lnRefundRateLimit = new Map(); // ip -> [timestamps]
    const LN_REFUND_WINDOWS = [{ ms: 60 * 60 * 1000, max: 10, label: 'hour' }];
    setInterval(() => sweepRateLimit(lnRefundRateLimit, 60 * 60 * 1000), 60 * 60 * 1000).unref?.();

    router.post('/request/:requestId/lightning-refund', async (req, res) => {
        const { requestId } = req.params;
        try {
            const normalized = lightning.normalizeLightningAddress((req.body || {}).address);
            if (!normalized.ok) {
                return res.status(400).json({ error: normalized.error });
            }

            const gate = withinLimit(lnRefundRateLimit, clientIp(req), LN_REFUND_WINDOWS);
            if (!gate.ok) {
                return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            }

            const row = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
            if (!row || !lightning.isLightningRow(row)) {
                return res.status(404).json({ error: 'Request not found.' });
            }
            const state = lightning.refundState(row, config);
            if (state !== 'needs_address' && state !== 'retry_address') {
                const why = state === 'refunded' ? 'This order has already been refunded.'
                    : state === 'in_progress' ? 'A refund is already being sent.'
                        : state === 'manual' ? 'This refund needs the operator to look at it. They have been told.'
                            : 'This order is not waiting for a refund.';
                return res.status(409).json({ error: why, lightningRefund: state });
            }
            gate.record();

            // Conditional on the same money guards the refund itself uses, so an address
            // can never be swapped under a refund that is already paying.
            const write = await dbRun(
                db,
                `UPDATE requests SET lnRefundAddress = ?
                 WHERE id = ? AND paymentMethod = 'lightning' AND paymentTxId IS NOT NULL
                   AND opReturnTxId IS NULL AND refundTxId IS NULL AND pendingTxId IS NULL
                   AND status != 'refund_processing'`,
                [normalized.address, requestId]
            );
            if (write.changes !== 1) {
                return res.status(409).json({ error: 'This order changed while you were typing. Reload and try again.' });
            }
            events.record(db, requestId, events.KINDS.LIGHTNING_REFUND_ADDRESS, normalized.address);

            const fresh = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
            const { attemptRefund } = require('../refund');
            const result = await attemptRefund(fresh, db, rootNode, config, {
                allowStatuses: lightning.customerRefundStatuses(fresh),
            });
            const after = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);

            if (result.ok) {
                return res.status(200).json({ success: true, amount: result.amount, lightningRefund: 'refunded' });
            }
            return res.status(502).json({
                success: false,
                lightningRefund: lightning.refundState(after, config),
                error: lightning.refundState(after, config) === 'retry_address'
                    ? 'We could not pay that Lightning address. Check it, or try a different one.'
                    : 'The refund could not be completed automatically. The operator has been told and will sort it out.',
            });
        } catch (error) {
            console.error(`Error in lightning-refund for ${requestId}:`, error);
            res.status(500).json({ error: 'Failed to process the refund.' });
        }
    });

    router.delete('/request/:requestId', optionalApiKey, async (req, res) => {
        const { requestId } = req.params;
        console.log(`DELETE /api/request/${requestId}`);
        try {
            // Never let a cancel destroy the record of a paid request. Doing so would
            // discard the customer's message and refund address — the only record of
            // what their money was for. The cleanup job has the same guard.
            // A Lightning invoice can be settled in the second before the cancel arrives,
            // with the webhook still in flight. Ask phoenixd first, so a paid order is
            // refused here rather than archived and then found holding money.
            const lnRow = await dbGet(db, 'SELECT * FROM requests WHERE id = ?', [requestId]);
            if (lightning.isLightningRow(lnRow) && !lnRow.paymentTxId && !lnRow.archivedAt && config.LIGHTNING_CONFIGURED) {
                await lightning.checkInvoice(db, lnRow, config, {
                    onPaid: (fresh) => fulfillRequest(fresh, db, rootNode, config),
                });
            }

            const existing = await dbGet(
                db,
                'SELECT paymentTxId, paymentReceivedSatoshis, opReturnTxId, refundTxId FROM requests WHERE id = ?',
                [requestId]
            );
            if (existing && (existing.paymentTxId || existing.paymentReceivedSatoshis || existing.opReturnTxId || existing.refundTxId)) {
                return res.status(409).json({
                    error: 'This request has an associated payment and cannot be cancelled. Contact support if you need it resolved.',
                });
            }

            const result = await deleteRequest(requestId, db, config);

            if (!result.success) {
                return res.status(404).json({ error: result.error || 'Request not found' });
            }

            res.status(200).json({ message: 'Request deleted successfully' });
        } catch (error) {
            console.error(`Error deleting request ${requestId}:`, error);
            res.status(500).json({ error: 'Failed to delete request' });
        }
    });

    return router;
}

module.exports = createApiRouter;
// Exported for unit testing of the intake rules in isolation.
module.exports.validateRequestParams = validateRequestParams;
// For routes/christmas.js: the same limiter and the same payload ceilings an ordinary
// order goes through, rather than a second copy of either.
module.exports.withinLimit = withinLimit;
module.exports.sweepRateLimit = sweepRateLimit;
module.exports.readPayloadLimits = readPayloadLimits;
// Exported so the harness can assert on exactly what a public status poll may reveal.
module.exports.PUBLIC_REQUEST_FIELDS = PUBLIC_REQUEST_FIELDS;
module.exports.publicRequestView = publicRequestView;
