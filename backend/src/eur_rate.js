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
// sells for, never the gift, which is not converted at all. This module is kept away from
// every money path — nothing that builds or broadcasts a transaction may require it.
//
// FOUR SOURCES, AND TWO OF THEM MUST AGREE. It began with one, mempool.space — and from
// the machine this service runs on, mempool.space times out most of the time (CLAUDE.md,
// "The wallet view"). With one source that is not a slow price, it is a product that
// refuses every order paid in bitcoin. So the four are asked at once, and the answer is
// ready as soon as any two of them are within 2 % of each other: a source that hangs
// costs no time, and a source that is wrong cannot set the price alone. If no two agree
// the answer is "no" — the caller refuses to quote a card in sats rather than guess.

const axios = require('axios');
const appConfig = require('./config');

const SOURCES = [
    { name: 'kraken', url: 'https://api.kraken.com/0/public/Ticker?pair=XBTEUR', read: (d) => d && d.result && d.result.XXBTZEUR && d.result.XXBTZEUR.c && d.result.XXBTZEUR.c[0] },
    { name: 'coinbase', url: 'https://api.coinbase.com/v2/prices/BTC-EUR/spot', read: (d) => d && d.data && d.data.amount },
    { name: 'bitstamp', url: 'https://www.bitstamp.net/api/v2/ticker/btceur/', read: (d) => d && d.last },
    { name: 'mempool', url: 'https://mempool.space/api/v1/prices', read: (d) => d && d.EUR },
];
const FETCH_TIMEOUT_MS = 6000;
// How long an answer is reused before asking again.
const FRESH_MS = 60 * 1000;
// Anything outside this is a broken answer, not a market move.
const MIN_PLAUSIBLE = 1_000;
const MAX_PLAUSIBLE = 10_000_000;
// How close two sources must be to count as agreeing. Exchanges differ by a few tenths
// of a percent; 2 % is far outside that and far inside "one of them is broken".
const AGREE_WITHIN = 0.02;

let cached = null;   // { eurPerBtc, at }
let inFlight = null; // one fetch shared by everyone who asks meanwhile

function plausible(value) {
    return Number.isFinite(value) && value >= MIN_PLAUSIBLE && value <= MAX_PLAUSIBLE;
}

/**
 * The price at least two of `values` agree on, or null: the middle of the largest group
 * whose highest and lowest are within AGREE_WITHIN of each other.
 */
function consensus(values) {
    const sorted = values.filter(plausible).sort((a, b) => a - b);
    let best = null;
    for (let i = 0; i < sorted.length; i++) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] <= sorted[i] * (1 + AGREE_WITHIN)) j++;
        if (j > i && (!best || j - i > best.j - best.i)) best = { i, j };
    }
    if (!best) return null;
    const group = sorted.slice(best.i, best.j + 1);
    const mid = Math.floor(group.length / 2);
    return group.length % 2 ? group[mid] : (group[mid - 1] + group[mid]) / 2;
}

function fetchRate() {
    return new Promise((resolve, reject) => {
        const answers = [];
        const notes = [];
        let pending = SOURCES.length;
        let settled = false;
        const consider = () => {
            if (settled) return;
            const agreed = consensus(answers);
            if (agreed !== null) {
                settled = true;
                cached = { eurPerBtc: agreed, at: Date.now() };
                resolve(cached);
            } else if (pending === 0) {
                settled = true;
                reject(new Error(`no two price sources agree (${notes.join('; ') || 'none answered'})`));
            }
        };
        for (const source of SOURCES) {
            axios.get(source.url, { timeout: FETCH_TIMEOUT_MS })
                .then((res) => {
                    const value = Number(source.read(res.data));
                    if (plausible(value)) { answers.push(value); notes.push(`${source.name} ${value}`); }
                    else notes.push(`${source.name}: implausible ${JSON.stringify(source.read(res.data))}`.slice(0, 80));
                })
                .catch((error) => { notes.push(`${source.name}: ${String(error && error.message).slice(0, 60)}`); })
                .finally(() => { pending--; consider(); });
        }
    });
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

module.exports = { getEurPerBtc, consensus, SOURCES, AGREE_WITHIN, _reset };
