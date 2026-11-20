// backend/src/eur_rate.js
//
// The bitcoin price in euros, for one purpose: turning the euro price of a Christmas card
// into sats when the giver pays everything in bitcoin.
//
// The rate is fetched HERE, by the server, and fixed into the quote. The page shows its
// own figure for the preview, but a number the browser sends is a number the customer
// chose; it never prices anything.
//
// What a wrong rate can cost is bounded by the card: at most the 17.50 EUR a posted card
// sells for, never the gift, which is not converted at all. That is why one source with a
// sanity range is enough here, and why this module is kept away from every money path —
// nothing that builds or broadcasts a transaction may require it.

const axios = require('axios');
const appConfig = require('./config');

const SOURCE_URL = 'https://mempool.space/api/v1/prices';
const FETCH_TIMEOUT_MS = 8000;
// How long an answer is reused before asking again.
const FRESH_MS = 60 * 1000;
// Anything outside this is a broken answer, not a market move.
const MIN_PLAUSIBLE = 1_000;
const MAX_PLAUSIBLE = 10_000_000;

let cached = null;   // { eurPerBtc, at }
let inFlight = null; // one fetch shared by everyone who asks meanwhile

async function fetchRate() {
    const res = await axios.get(SOURCE_URL, { timeout: FETCH_TIMEOUT_MS });
    const eur = Number(res.data && res.data.EUR);
    if (!Number.isFinite(eur) || eur < MIN_PLAUSIBLE || eur > MAX_PLAUSIBLE) {
        throw new Error(`implausible EUR price: ${JSON.stringify(res.data && res.data.EUR)}`);
    }
    cached = { eurPerBtc: eur, at: Date.now() };
    return cached;
}

/**
 * @returns {Promise<{ok: true, eurPerBtc: number, at: number} | {ok: false, reason: string}>}
 *
 * A rate that could not be refreshed is still used while it is younger than
 * EUR_RATE_MAX_AGE_MS. Older than that, the answer is "no": the caller refuses to quote a
 * card in sats rather than guess, and the giver can still pay the card by credit card.
 */
async function getEurPerBtc(config = appConfig) {
    const now = Date.now();
    if (cached && now - cached.at < FRESH_MS) return { ok: true, ...cached };
    try {
        if (!inFlight) inFlight = fetchRate().finally(() => { inFlight = null; });
        const fresh = await inFlight;
        return { ok: true, ...fresh };
    } catch (error) {
        if (cached && now - cached.at < config.EUR_RATE_MAX_AGE_MS) {
            console.warn(`[EurRate] Refresh failed (${error.message}); using the rate from ${Math.round((now - cached.at) / 1000)}s ago.`);
            return { ok: true, ...cached };
        }
        console.warn(`[EurRate] No usable EUR price: ${error.message}`);
        return { ok: false, reason: error.message };
    }
}

/** For tests only. */
function _reset() { cached = null; inFlight = null; }

module.exports = { getEurPerBtc, SOURCE_URL, _reset };
