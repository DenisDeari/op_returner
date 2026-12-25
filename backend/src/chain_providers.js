// backend/src/chain_providers.js
//
// Multi-provider blockchain access with ordered fallback.
//
// Previously both UTXO lookup and broadcast went exclusively to BlockCypher. A single
// rejection or outage there meant a paid request failed permanently and the customer's
// money sat unfulfilled. Every call here tries providers in order and only gives up
// once all of them have failed.
//
// A provider error is classified as PERMANENT (the transaction itself is invalid, so
// retrying anywhere is pointless) or TRANSIENT (rate limit, outage, network). Only
// transient failures are worth retrying later.

const axios = require('axios');
const bitcoin = require('bitcoinjs-lib');

const HTTP_TIMEOUT_MS = 20000;
// Read-only address lookups get a tighter deadline than a broadcast does. A wallet scan
// issues a great many of them, and waiting the full 20 s on a rate-limited host before
// falling back to the next one is what made an early version of the scan take 87 s.
const LOOKUP_TIMEOUT_MS = 8000;
// How many addresses a wallet scan derives and looks up per round. Not a provider batch
// — the Esplora hosts have no multi-address endpoint, so these still go out as
// individual requests, throttled by WALLET_SCAN_CONCURRENCY. It only sets how far ahead
// the scan looks before deciding whether the gap limit has been reached.
const SUMMARY_BATCH_SIZE = 20;

// Substrings that indicate the transaction is fundamentally unacceptable to the network.
// Retrying these against another provider or at a later time cannot help.
const PERMANENT_ERROR_PATTERNS = [
    'dust',
    'non-standard',
    'non standard',
    'scriptpubkey',
    'bad-txns',
    // Bitcoin Core's reject reasons for an OP_RETURN a node's policy will not carry.
    // Without these, a bare "datacarrier" reply matches nothing above and is read as
    // TRANSIENT — so the request would retry to MAX_FULFILL_ATTEMPTS against a limit that
    // cannot change between attempts, then refund anyway, having burned the budget and
    // delayed the customer's money for nothing.
    //
    // They are permanent AND contested: see CONSENSUS_INVALID_PATTERNS below. Every host
    // gets asked, and only unanimous refusal is final.
    'datacarrier',
    'multi-op-return',
];

// These are NOT failures. They mean the transaction is already in the mempool or a
// block — i.e. the broadcast succeeded, possibly on an earlier attempt whose HTTP
// response we never saw. Treating them as failures would mark a delivered request as
// failed and then try to refund money that has already been spent.
const ALREADY_BROADCAST_PATTERNS = [
    'txn-already-known',
    'txn-already-in-mempool',
    'already in block chain',
    'transaction already in block chain',
    'already known',
    'duplicate transaction',
    // Bitcoin Core 28+ for a transaction that is already CONFIRMED and still has an
    // unspent output ("Transaction outputs already in utxo set"). Older versions said
    // "already in block chain". Either way: it is on chain, which is success.
    'already in utxo set',
];

// The inputs are gone, which almost always means an earlier attempt for this request
// really did confirm. Never auto-refund on this: the funds are no longer there.
const INPUTS_SPENT_PATTERNS = [
    'missing inputs',
    'bad-txns-inputs-missingorspent',
    'inputs-missingorspent',
];

// The transaction is well-formed but underpays. NOT permanent: another provider may
// have a lower threshold, and rebuilding at a higher fee rate fixes it outright.
// These must be matched BEFORE the generic patterns, because providers phrase it as
// "non standard: low fee rate" — which would otherwise look permanent and both skip
// the fallback providers and stop the request from ever being retried.
const FEE_TOO_LOW_PATTERNS = [
    'low fee rate',
    'min relay fee not met',
    'mempool min fee not met',
    'insufficient fee',
    'fee too low',
    'min_relay_fee',
    'tx-fee-too-low',
];

// Dust is the one permanent rejection where providers genuinely disagree. Bitcoin Core
// discounts the witness part of a spend when it computes the threshold, putting a P2WSH
// output at 330 sats; BlockCypher does not, and wants 573. On 2026-08-06 it rejected two
// paid orders at 548 sats as "non standard: dust" and, because a permanent rejection
// stops the fallback dead, blockstream and mempool.space were never asked — both would
// almost certainly have taken them. Both customers were refunded instead.
//
// So this stays permanent, but only once every host has had its say. Unlike a fee
// rejection it is not retryable afterwards: nothing about trying again later changes the
// output value, so a request whose providers all agree should refund rather than spin.
const DUST_PATTERNS = ['dust'];

// THE LINE THAT MATTERS: consensus invalidity vs node policy.
//
// A `bad-txns-*` rejection means the transaction breaks a consensus rule. Every node on
// earth agrees, so the first host to say so is telling the whole truth and there is
// nothing to gain by asking the others.
//
// Everything else in PERMANENT_ERROR_PATTERNS is *standardness* — a policy judgement each
// node operator configures. Policy differs per host BY DESIGN, so one host's refusal is
// its opinion, not a verdict. Dust was the first case where that bit us. It is not the
// only one:
//
//   `datacarrier` — the OP_RETURN size limit. Bitcoin Core v30 (October 2025) raised the
//   default from 83 bytes to 100,000 and the option stayed configurable; Bitcoin Knots
//   keeps the old limit and is actively promoted as the alternative. So a multi-kilobyte
//   OP_RETURN is standard to one host and non-standard to the next, RIGHT NOW, by the
//   deliberate choice of whoever runs them. BlockCypher is first in our broadcast order
//   and we do not know which policy it runs.
//
// Without this, a BlockCypher datacarrier rejection would stop the chain dead, be
// classified permanent, and auto-refund an order that both Esplora hosts would very
// likely have accepted — the 2026-08-06 sequence exactly, with a different reason string.
//
// CLAUDE.md says not to extend the dust exception without the same evidence of genuine
// disagreement. That evidence here is stronger than it was for dust: this one is a
// documented, contested, actively-configured split in the network.
//
// A contested rejection is still PERMANENT once every host agrees — retrying does not
// shrink a payload any more than it raises an output value — so the caller still refunds
// rather than spinning.
const CONSENSUS_INVALID_PATTERNS = ['bad-txns'];

function classifyError(message) {
    const lower = String(message || '').toLowerCase();
    const alreadyBroadcast = ALREADY_BROADCAST_PATTERNS.some((p) => lower.includes(p));
    const feeTooLow = FEE_TOO_LOW_PATTERNS.some((p) => lower.includes(p));
    const inputsSpent = INPUTS_SPENT_PATTERNS.some((p) => lower.includes(p));
    const permanent = !alreadyBroadcast && !feeTooLow
        && (inputsSpent || PERMANENT_ERROR_PATTERNS.some((p) => lower.includes(p)));
    // Only meaningful when the rejection is otherwise permanent — "dust" appearing in an
    // already-known or fee-too-low message must not defer those classifications.
    const dust = permanent && !inputsSpent && DUST_PATTERNS.some((p) => lower.includes(p));

    // A standardness rejection is one host's policy, so ask the others before believing
    // it. A consensus rejection (`bad-txns-*`) is universal — stop at the first host, as
    // before. `inputsSpent` is excluded because it means the money has already moved,
    // which is not a matter of opinion and must never be re-attempted elsewhere.
    const consensusInvalid = CONSENSUS_INVALID_PATTERNS.some((p) => lower.includes(p));
    const contested = permanent && !inputsSpent && !consensusInvalid;

    return {
        permanent, alreadyBroadcast, feeTooLow, inputsSpent, dust, contested, consensusInvalid,
        message: String(message || 'unknown error'),
    };
}

function extractErrorMessage(error) {
    const data = error?.response?.data;
    let message;
    if (typeof data === 'string' && data.trim()) message = data.trim();
    else if (data?.error) message = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    else if (data) message = JSON.stringify(data);
    // A connection that never got as far as a response carries no body and, for Node's
    // AggregateError, an empty message too — which used to surface as a bare
    // "unknown error" that said nothing about what went wrong. Fall back to the syscall
    // code so the log names the actual problem.
    else message = error?.message || error?.code || 'unknown error';

    // Prefixed rather than substituted, so every existing classification pattern still
    // matches on the original text.
    const status = error?.response?.status;
    const code = !status && error?.code && !String(message).includes(error.code) ? `${error.code}: ` : '';
    return status ? `HTTP ${status}: ${message}` : `${code}${message}`;
}

// A host that is rate-limiting us, or that we cannot connect to, is tried last for a
// while. Without this a wallet scan pays the same failure once per address: connections
// from this machine to mempool.space time out most of the time — not always, it does get
// through intermittently — which cost about two seconds on each of 160 lookups before
// the host was demoted.
//
// Cooling down only reorders providers, never removes one, and callers must opt in. It
// is deliberately NOT used for broadcasts; see the note in tryProviders.
const UNHEALTHY_PROVIDER_PATTERNS = [
    // rate limiting
    'http 429', 'too many requests', 'rate limit', 'rate-limit',
    // transport: the request never reached the service
    'etimedout', 'econnrefused', 'econnreset', 'enotfound', 'enetunreach',
    'ehostunreach', 'eai_again', 'socket hang up', 'timeout of',
];
const PROVIDER_COOLDOWN_MS = 5 * 60 * 1000;
const providerCooldowns = new Map(); // provider name -> epoch ms until which it is deprioritised

function isProviderUnhealthy(message) {
    const lower = String(message || '').toLowerCase();
    return UNHEALTHY_PROVIDER_PATTERNS.some((p) => lower.includes(p));
}

// --- Provider definitions -------------------------------------------------

// Esplora-compatible hosts (mempool.space and blockstream.info share the same REST shape).
function esploraBase(host, networkName) {
    return networkName === 'main' ? `${host}/api` : `${host}/testnet/api`;
}

function buildProviders(config) {
    const providers = [];

    // BlockCypher first: it is the account the webhooks are registered against, so
    // keeping it primary preserves existing behaviour when it is healthy.
    if (config.BLOCKCYPHER_TOKEN) {
        providers.push({
            name: 'blockcypher',
            async broadcast(txHex) {
                const url = `${config.BLOCKCYPHER_API_BASE}/txs/push?token=${config.BLOCKCYPHER_TOKEN}`;
                const res = await axios.post(url, { tx: txHex }, { timeout: HTTP_TIMEOUT_MS });
                return res.data?.tx?.hash || null;
            },
            async getTxOutputs(txId) {
                const url = `${config.BLOCKCYPHER_API_BASE}/txs/${txId}?token=${config.BLOCKCYPHER_TOKEN}&includeScript=true`;
                const res = await axios.get(url, { timeout: HTTP_TIMEOUT_MS });
                const outputs = res.data?.outputs;
                if (!Array.isArray(outputs)) throw new Error('malformed tx response');
                return outputs.map((o) => ({
                    addresses: o.addresses || [],
                    value: o.value,
                    script: o.script || null,
                }));
            },
            async getTxInputAddresses(txId) {
                const url = `${config.BLOCKCYPHER_API_BASE}/txs/${txId}?token=${config.BLOCKCYPHER_TOKEN}`;
                const res = await axios.get(url, { timeout: HTTP_TIMEOUT_MS });
                const inputs = res.data?.inputs;
                if (!Array.isArray(inputs)) throw new Error('malformed tx response');
                return inputs.flatMap((i) => i.addresses || []).filter(Boolean);
            },
            async getAddressStats(address) {
                const url = `${config.BLOCKCYPHER_API_BASE}/addrs/${address}/balance?token=${config.BLOCKCYPHER_TOKEN}`;
                const res = await axios.get(url, { timeout: HTTP_TIMEOUT_MS });
                return {
                    totalReceived: res.data?.total_received ?? 0,
                    balance: res.data?.final_balance ?? 0,
                };
            },
            async getAddressSummary(address) {
                const url = `${config.BLOCKCYPHER_API_BASE}/addrs/${address}/balance?token=${config.BLOCKCYPHER_TOKEN}`;
                const res = await axios.get(url, { timeout: LOOKUP_TIMEOUT_MS });
                return normalizeBlockcypherBalance(res.data || {});
            },
            async getUnspent(address) {
                const url = `${config.BLOCKCYPHER_API_BASE}/addrs/${address}?unspentOnly=true&token=${config.BLOCKCYPHER_TOKEN}`;
                const res = await axios.get(url, { timeout: HTTP_TIMEOUT_MS });
                return (res.data?.txrefs || [])
                    .filter((r) => !r.spent)
                    .map((r) => ({ txId: r.tx_hash, vout: r.tx_output_n, value: r.value, confirmations: r.confirmations ?? 0 }));
            },
        });
    }

    for (const host of ['https://mempool.space', 'https://blockstream.info']) {
        const base = esploraBase(host, config.NETWORK_NAME);
        providers.push({
            name: host.replace('https://', ''),
            async broadcast(txHex) {
                // Esplora takes the raw hex as the request body and returns the txid as plain text.
                const res = await axios.post(`${base}/tx`, txHex, {
                    headers: { 'Content-Type': 'text/plain' },
                    timeout: HTTP_TIMEOUT_MS,
                });
                return typeof res.data === 'string' ? res.data.trim() : null;
            },
            async getTxOutputs(txId) {
                const res = await axios.get(`${base}/tx/${txId}`, { timeout: HTTP_TIMEOUT_MS });
                const vout = res.data?.vout;
                if (!Array.isArray(vout)) throw new Error('malformed tx response');
                return vout.map((o) => ({
                    addresses: o.scriptpubkey_address ? [o.scriptpubkey_address] : [],
                    value: o.value,
                    script: o.scriptpubkey || null,
                }));
            },
            async getTxInputAddresses(txId) {
                const res = await axios.get(`${base}/tx/${txId}`, { timeout: HTTP_TIMEOUT_MS });
                const vin = res.data?.vin;
                if (!Array.isArray(vin)) throw new Error('malformed tx response');
                return vin.map((v) => v?.prevout?.scriptpubkey_address).filter(Boolean);
            },
            // Whether a transaction has been mined. Esplora only — there is deliberately
            // no BlockCypher implementation, so `tryProviders` filters it out of the
            // candidate list entirely and this can never spend the webhooks' allowance.
            //
            // NOTE: `/tx/:id/status` answers HTTP 200 {"confirmed": false} for a txid that
            // does not exist at all, exactly as it does for one sitting in the mempool.
            // The two are indistinguishable here, so a false means "not mined", never
            // "dropped". Only ever widen this to a real absence check via GET /tx/:id,
            // which 404s — and think hard first, because we only ever ask about txids our
            // own broadcast returned.
            async getTxStatus(txId) {
                const res = await axios.get(`${base}/tx/${txId}/status`, { timeout: HTTP_TIMEOUT_MS });
                const d = res.data;
                if (!d || typeof d.confirmed !== 'boolean') throw new Error('malformed status response');
                return {
                    confirmed: d.confirmed,
                    blockHeight: Number.isFinite(d.block_height) ? d.block_height : null,
                    blockTime: Number.isFinite(d.block_time) ? d.block_time : null,
                };
            },
            async getAddressStats(address) {
                const res = await axios.get(`${base}/address/${address}`, { timeout: HTTP_TIMEOUT_MS });
                const cs = res.data?.chain_stats || {};
                const ms = res.data?.mempool_stats || {};
                return {
                    totalReceived: (cs.funded_txo_sum || 0) + (ms.funded_txo_sum || 0),
                    balance: (cs.funded_txo_sum || 0) - (cs.spent_txo_sum || 0),
                };
            },
            async getAddressSummary(address) {
                const res = await axios.get(`${base}/address/${address}`, { timeout: LOOKUP_TIMEOUT_MS });
                const cs = res.data?.chain_stats || {};
                const ms = res.data?.mempool_stats || {};
                return {
                    confirmed: (cs.funded_txo_sum || 0) - (cs.spent_txo_sum || 0),
                    unconfirmed: (ms.funded_txo_sum || 0) - (ms.spent_txo_sum || 0),
                    // Note: this counts every output paying the address, including change
                    // the address sent back to itself, so for a self-spending address like
                    // the treasury it reads far higher than BlockCypher's total_received,
                    // which nets those out. Both are self-consistent and both give the
                    // same balance. Only balance and txCount are comparable across
                    // providers, so those are the numbers the wallet view relies on.
                    totalReceived: (cs.funded_txo_sum || 0) + (ms.funded_txo_sum || 0),
                    totalSent: (cs.spent_txo_sum || 0) + (ms.spent_txo_sum || 0),
                    txCount: (cs.tx_count || 0) + (ms.tx_count || 0),
                };
            },
            async getUnspent(address) {
                const res = await axios.get(`${base}/address/${address}/utxo`, { timeout: HTTP_TIMEOUT_MS });
                return (res.data || []).map((u) => ({
                    txId: u.txid,
                    vout: u.vout,
                    value: u.value,
                    confirmations: u.status?.confirmed ? 1 : 0,
                }));
            },
        });
    }

    return providers;
}

// --- Generic fallback runner ---------------------------------------------

async function tryProviders(config, methodName, args, { label, onlyProviders, useCooldown = false }) {
    let providers = buildProviders(config).filter((p) => typeof p[methodName] === 'function');

    // Some callers restrict which hosts may answer at all. The wallet view does: it
    // issues one request per derived address, and BlockCypher bills each one against the
    // free-tier quota that the payment webhooks and broadcasts depend on. A *preference*
    // was not enough — once a preferred host was demoted for rate-limiting, BlockCypher
    // moved up and got the traffic anyway. This is a hard restriction so the invariant
    // holds no matter what order things end up in.
    if (onlyProviders && onlyProviders.length) {
        const rank = (p) => onlyProviders.indexOf(p.name);
        providers = providers.filter((p) => rank(p) !== -1).sort((a, b) => rank(a) - rank(b));
    }

    // Reordering is opt-in, and deliberately NOT used for broadcasts.
    //
    // tryProviders stops at the first PERMANENT rejection and never consults the
    // remaining hosts. So changing the order changes which host gets to pronounce a
    // transaction permanently invalid — and a permanent rejection is what triggers an
    // automatic refund. A wallet scan hitting a rate limit must not be able to reshuffle
    // that and turn a deliverable order into a refunded one.
    if (useCooldown && providers.length > 1 && providerCooldowns.size > 0) {
        const now = Date.now();
        const cooling = (p) => ((providerCooldowns.get(p.name) || 0) > now ? 1 : 0);
        // Stable sort, so the order chosen above survives among hosts of equal health.
        providers = [...providers].sort((a, b) => cooling(a) - cooling(b));
    }

    const attempts = [];

    for (const provider of providers) {
        try {
            const result = await provider[methodName](...args);
            if (result !== null && result !== undefined) {
                if (attempts.length > 0) {
                    console.log(`[ChainProviders] ${label} succeeded via ${provider.name} after ${attempts.length} failure(s).`);
                }
                return { ok: true, value: result, provider: provider.name, attempts };
            }
            attempts.push({ provider: provider.name, error: 'empty response' });
        } catch (error) {
            const classified = classifyError(extractErrorMessage(error));
            attempts.push({
                provider: provider.name,
                error: classified.message,
                permanent: classified.permanent,
                dust: classified.dust,
                contested: classified.contested,
            });

            if (isProviderUnhealthy(classified.message)) {
                const until = Date.now() + PROVIDER_COOLDOWN_MS;
                if (!(providerCooldowns.get(provider.name) > Date.now())) {
                    console.warn(`[ChainProviders] ${provider.name} looks unhealthy (${classified.message}); trying it last for the next ${PROVIDER_COOLDOWN_MS / 1000}s.`);
                }
                providerCooldowns.set(provider.name, until);
            }

            // "Already known" means an earlier attempt succeeded. Report it as success.
            if (classified.alreadyBroadcast) {
                console.log(`[ChainProviders] ${label}: ${provider.name} reports the transaction is already known — treating as success.`);
                return { ok: true, value: null, provider: provider.name, alreadyBroadcast: true, attempts };
            }

            console.warn(`[ChainProviders] ${label} failed via ${provider.name}: ${classified.message}`);

            // A CONSENSUS-invalid transaction is rejected identically everywhere, so the
            // first host to say so has told us everything and we stop. A STANDARDNESS
            // rejection is that host's own policy — dust thresholds and datacarrier limits
            // are both configured per node — so put it to the remaining hosts first. If
            // they all agree it is returned as permanent below.
            if (classified.permanent && !classified.contested) {
                return {
                    ok: false, permanent: true, inputsSpent: classified.inputsSpent,
                    reason: classified.message, attempts,
                };
            }
            if (classified.contested) {
                console.warn(`[ChainProviders] ${label}: ${provider.name} rejects this on POLICY (${classified.message}), `
                    + 'which differs per node — asking the remaining hosts before accepting it.');
            }
            // A fee rejection is worth trying elsewhere — thresholds differ per provider —
            // so fall through to the next one rather than giving up here.
        }
    }

    // Every host has now refused. A policy rejection that none of them contradicted is as
    // permanent as it first looked, and must be reported that way: retrying changes
    // neither an output value nor a payload size, so the caller should refund rather than
    // keep the request spinning.
    //
    // The first contested attempt is reported, not the last: it is the one that describes
    // the transaction, where a later host may merely have echoed a generic refusal.
    const contestedAttempt = attempts.find((a) => a.contested || a.dust);
    if (contestedAttempt) {
        return { ok: false, permanent: true, reason: contestedAttempt.error, attempts };
    }

    return {
        ok: false,
        permanent: false,
        reason: attempts.length ? attempts[attempts.length - 1].error : 'no providers configured',
        attempts,
    };
}

/**
 * Broadcasts a signed transaction, falling back across providers.
 *
 * @param {string} txHex
 * @param {object} config
 * @param {string} [expectedTxId] - locally computed txid, used when a provider reports
 *   the transaction is already known and therefore returns no id of its own.
 * @returns {Promise<{ok: true, txId: string, provider: string, alreadyBroadcast?: boolean}
 *   | {ok: false, permanent: boolean, inputsSpent?: boolean, reason: string, attempts: object[]}>}
 */
async function broadcastTransaction(txHex, config, expectedTxId) {
    const result = await tryProviders(config, 'broadcast', [txHex], { label: 'broadcast' });
    if (result.ok) {
        return {
            ok: true,
            txId: result.value || expectedTxId || null,
            provider: result.provider,
            alreadyBroadcast: !!result.alreadyBroadcast,
        };
    }
    return {
        ok: false,
        permanent: !!result.permanent,
        inputsSpent: !!result.inputsSpent,
        feeTooLow: (result.attempts || []).some((a) => FEE_TOO_LOW_PATTERNS.some((p) => String(a.error).toLowerCase().includes(p))),
        reason: result.reason,
        attempts: result.attempts,
    };
}

/**
 * Whether a specific transaction output has already been spent. Used to avoid retrying
 * a request whose payment UTXO is gone — that means an earlier attempt really did
 * confirm, so retrying would build a doomed double-spend and refunding would find
 * nothing to return.
 *
 * Only the Esplora providers expose this, so it is queried directly rather than via
 * the generic runner.
 * @returns {Promise<{ok: true, spent: boolean} | {ok: false, reason: string}>}
 */
async function isOutputSpent(txId, vout, config) {
    for (const host of ['https://mempool.space', 'https://blockstream.info']) {
        const base = esploraBase(host, config.NETWORK_NAME);
        try {
            const res = await axios.get(`${base}/tx/${txId}/outspend/${vout}`, { timeout: HTTP_TIMEOUT_MS });
            if (res.data && typeof res.data.spent === 'boolean') {
                return { ok: true, spent: res.data.spent, spentBy: res.data.txid || null };
            }
        } catch (error) {
            console.warn(`[ChainProviders] outspend check failed via ${host}: ${extractErrorMessage(error)}`);
        }
    }
    return { ok: false, reason: 'all providers failed the outspend check' };
}

/**
 * Finds the output of `txId` that pays `address`, falling back across providers.
 * @returns {Promise<{ok: true, vout: number, value: number, script: string|null} | {ok: false, reason: string}>}
 */
async function findUtxoForAddress(txId, address, config) {
    const result = await tryProviders(config, 'getTxOutputs', [txId], { label: `utxo-lookup ${txId.slice(0, 12)}` });
    if (!result.ok) {
        return { ok: false, reason: result.reason };
    }

    const outputs = result.value;
    for (let i = 0; i < outputs.length; i++) {
        if (outputs[i].addresses.includes(address)) {
            return { ok: true, vout: i, value: outputs[i].value, script: outputs[i].script, provider: result.provider };
        }
    }
    return { ok: false, reason: `no output paying ${address} in tx ${txId}` };
}

/**
 * Total satoshis ever received by an address. Used to guarantee the cleanup job
 * never deletes a request that a customer has actually paid.
 */
async function getAddressStats(address, config, options = {}) {
    const result = await tryProviders(config, 'getAddressStats', [address], {
        label: `address-stats ${address.slice(0, 12)}`,
        ...options,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    return { ok: true, ...result.value, provider: result.provider };
}

/**
 * The Esplora hosts, in the order the wallet view uses them. Callers that sweep many
 * addresses on a timer pass this so they cannot spend the BlockCypher allowance the
 * webhooks and broadcasts depend on — the same rule `getAddressSummary` enforces for the
 * wallet scan. Never use it for a broadcast: see the note in `tryProviders` about who
 * gets to declare a transaction invalid.
 */
// mempool.space first since 2026-10-03. It used to be last because every request to it
// timed out — which turned out to be one dead server address Node insisted on (config.js,
// autoSelectFamily) — while blockstream.info now answers this network's IP with 429 Too
// Many Requests most of the time. Read load goes where it is answered; the cooldown still
// demotes whichever host misbehaves. Broadcasts are NOT ordered by this (see tryProviders).
const ESPLORA_ONLY = Object.freeze(['mempool.space', 'blockstream.info']);

/**
 * Resolves the payer's address by reading the funding transaction's inputs from a
 * blockchain provider.
 *
 * This is deliberately NOT taken from the webhook request body: that endpoint is
 * unauthenticated, so a forged notification could otherwise set the refund destination
 * to an attacker's address and have a later refund pay them instead of the customer.
 *
 * @returns {Promise<{ok: true, address: string} | {ok: false, reason: string}>}
 */
async function getPayerAddress(txId, config) {
    const result = await tryProviders(config, 'getTxInputAddresses', [txId], { label: `payer-lookup ${String(txId).slice(0, 12)}` });
    if (!result.ok) return { ok: false, reason: result.reason };
    const addresses = result.value || [];
    if (addresses.length === 0) return { ok: false, reason: 'transaction has no resolvable input addresses' };
    return { ok: true, address: addresses[0], provider: result.provider };
}

/**
 * Has this transaction been mined?
 *
 * Esplora only and cooldown-aware, because this runs on a timer over a table that grows
 * forever — the same rule the wallet scan follows, for the same reason.
 *
 * A failed read returns `{ok: false}` and NEVER a synthesised `confirmed: false`. The
 * caller must leave its record untouched in that case: "a balance that could not be read
 * is never shown as 0" applies here verbatim, and painting an order as unconfirmed
 * because a host timed out would be the same mistake in a different column.
 *
 * @returns {Promise<{ok: true, confirmed: boolean, blockHeight: number|null} | {ok: false, reason: string}>}
 */
async function getTxStatus(txId, config) {
    if (!/^[0-9a-f]{64}$/i.test(String(txId || ''))) {
        return { ok: false, reason: 'not a txid' };
    }
    const result = await tryProviders(config, 'getTxStatus', [txId], {
        label: `tx-status ${String(txId).slice(0, 12)}`,
        onlyProviders: ESPLORA_ONLY,
        useCooldown: true,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    return {
        ok: true,
        confirmed: !!result.value.confirmed,
        blockHeight: result.value.blockHeight ?? null,
        provider: result.provider,
    };
}

/**
 * Whether a transaction exists at all — in a mempool or in a block.
 *
 * NOT getTxStatus. Esplora's `/tx/:id/status` answers 200 {"confirmed": false} for a txid
 * that does not exist, exactly as for one in the mempool (see the note on getTxStatus),
 * so it can never tell "sitting in the mempool" from "never broadcast". `GET /tx/:id`
 * answers 404 for an unknown txid, and that is the absence check money paths need: the
 * Lightning path asks it before deciding whether a transaction it signed is on the
 * network, and getting that wrong either marks an unpublished message as delivered or
 * publishes a delivered one twice.
 *
 * Three answers, and the third is not a guess in either direction:
 *   found: true    — some host has it (confirmed tells which)
 *   found: false   — EVERY host answered, and every one said 404
 *   ok: false      — anything else: a timeout, a 5xx, a rate limit on even one host
 *
 * Every host is asked, not the first that answers: one host's mempool can lack a
 * transaction another has, and a single 404 is that host's view, not the network's.
 *
 * @returns {Promise<{ok: true, found: boolean, confirmed?: boolean, blockHeight?: number|null}
 *   | {ok: false, reason: string}>}
 */
async function findTransaction(txId, config) {
    if (!/^[0-9a-f]{64}$/i.test(String(txId || ''))) {
        return { ok: false, reason: 'not a txid' };
    }
    const answers = await Promise.all(['https://blockstream.info', 'https://mempool.space'].map(async (host) => {
        const base = esploraBase(host, config.NETWORK_NAME);
        try {
            const res = await axios.get(`${base}/tx/${txId}`, { timeout: LOOKUP_TIMEOUT_MS });
            const status = (res.data && res.data.status) || {};
            if (!res.data || res.data.txid !== String(txId).toLowerCase()) {
                return { host, error: 'malformed transaction response' };
            }
            return { host, found: true, confirmed: !!status.confirmed, blockHeight: Number.isFinite(status.block_height) ? status.block_height : null };
        } catch (error) {
            if (error && error.response && error.response.status === 404) return { host, found: false };
            return { host, error: extractErrorMessage(error) };
        }
    }));
    const hit = answers.find((a) => a.found === true);
    if (hit) return { ok: true, found: true, confirmed: hit.confirmed, blockHeight: hit.blockHeight, provider: hit.host };
    const failed = answers.filter((a) => a.error);
    if (failed.length) {
        return { ok: false, reason: failed.map((a) => `${a.host.replace('https://', '')}: ${a.error}`).join('; ') };
    }
    return { ok: true, found: false };
}

/**
 * Whether a FAILED broadcast might nonetheless have been accepted somewhere.
 *
 * tryProviders stops at the first definite refusal, and a host before it may have failed
 * without saying no — a timeout or a 5xx can hide an acceptance whose answer was lost. A
 * refusal (on policy, on fee, on spent inputs) is an answer; anything else is not. Only a
 * failure whose every attempt was an answer proves the transaction entered no mempool.
 */
function mayHaveBeenAccepted(result) {
    return (result && result.attempts ? result.attempts : []).some((a) => {
        const c = classifyError(a.error);
        return !c.permanent && !c.feeTooLow && !c.alreadyBroadcast;
    });
}

/**
 * What became of a transaction we signed: is it out there, provably gone, or unknown?
 *
 * The question every retry of a signed treasury transaction has to answer before deciding
 * between "it is published", "build it again" and "wait". Getting it wrong either way
 * costs money: believing a transaction exists when it does not records an undelivered
 * message as delivered; believing it is gone when it is not publishes the message twice.
 *
 *   exists   some host has it (findTransaction), or one of its inputs is spent BY it.
 *   dead     one of its inputs is spent by a DIFFERENT transaction that is CONFIRMED. Two
 *            spends of one output cannot both confirm, so ours never will. A confirmed
 *            fact needs only one host to report it.
 *   unknown  everything else — hosts unreachable, an input spent by an unconfirmed
 *            transaction (which could still be replaced), or simply not out there yet.
 *            "Not found by the explorers" is deliberately NOT "dead": broadcasts go to
 *            BlockCypher first, and a host's mempool can lack what another has.
 *
 * @returns {Promise<{state: 'exists'|'dead'|'unknown', confirmed?: boolean, conflict?: string, reason?: string}>}
 */
async function signedTxFate(txHex, config) {
    let tx;
    try {
        tx = bitcoin.Transaction.fromHex(txHex);
    } catch (e) {
        return { state: 'unknown', reason: `cannot parse: ${e.message}` };
    }
    const txId = tx.getId();
    const reasons = [];

    const found = await findTransaction(txId, config);
    if (found.ok && found.found) return { state: 'exists', confirmed: !!found.confirmed };
    if (!found.ok) reasons.push(found.reason);

    for (const input of tx.ins) {
        const prev = Buffer.from(input.hash).reverse().toString('hex');
        let answer = null;
        for (const host of ['https://mempool.space', 'https://blockstream.info']) {
            const base = esploraBase(host, config.NETWORK_NAME);
            try {
                const res = await axios.get(`${base}/tx/${prev}/outspend/${input.index}`, { timeout: LOOKUP_TIMEOUT_MS });
                if (res.data && typeof res.data.spent === 'boolean') {
                    answer = { spent: res.data.spent, spentBy: res.data.txid || null, confirmed: !!(res.data.status && res.data.status.confirmed) };
                    break;
                }
            } catch (error) {
                reasons.push(`${host.replace('https://', '')} outspend ${prev.slice(0, 12)}:${input.index}: ${extractErrorMessage(error)}`);
            }
        }
        if (!answer) continue;
        if (answer.spent && answer.spentBy === txId) return { state: 'exists', confirmed: answer.confirmed };
        if (answer.spent && answer.spentBy && answer.spentBy !== txId && answer.confirmed) {
            return { state: 'dead', conflict: answer.spentBy };
        }
    }
    return { state: 'unknown', reason: reasons.join('; ') || 'not on any host yet, and no input spent by a confirmed conflict' };
}

/** Maps a BlockCypher /balance payload onto the shape the wallet view expects. */
function normalizeBlockcypherBalance(d) {
    return {
        confirmed: d.balance ?? 0,
        unconfirmed: d.unconfirmed_balance ?? 0,
        totalReceived: d.total_received ?? 0,
        totalSent: d.total_sent ?? 0,
        txCount: (d.n_tx ?? 0) + (d.unconfirmed_n_tx ?? 0),
    };
}

/**
 * Balances for many addresses, fetched a few at a time.
 *
 * BlockCypher does have a multi-address endpoint, and an earlier version of this used
 * it. It was removed: BlockCypher bills each address in the batch against the quota, so
 * a single wallet scan returned twenty 429s at once and spent the allowance that the
 * payment webhooks and broadcasts depend on. Scanning must never cost the money paths
 * their API budget, so it stays on the Esplora hosts, which have no such limit and are
 * not used for webhook registration.
 *
 * @param {string[]} addresses
 * @returns {Promise<Map<string, object>>} address -> {ok: true, …} | {ok: false, reason}
 */
async function getAddressSummaries(addresses, config, { deadline = null } = {}) {
    const results = new Map();
    const wanted = [...new Set(addresses)];
    if (wanted.length === 0) return results;

    const past = () => deadline !== null && Date.now() > deadline;

    const concurrency = config.WALLET_SCAN_CONCURRENCY || 4;
    for (let i = 0; i < wanted.length; i += concurrency) {
        // Checked per chunk, not just by the caller between batches. With both hosts
        // failing, one round costs two timeouts, and a 20-address batch is five rounds —
        // long enough to blow the whole scan budget before control ever returns upstream.
        if (past()) break;
        const chunk = wanted.slice(i, i + concurrency);
        await Promise.all(chunk.map(async (address) => {
            results.set(address, await getAddressSummary(address, config));
        }));
    }

    // One gentle retry for whatever failed. Rate limits are transient by definition, and
    // a single address that came back empty would otherwise be reported as an unknown
    // balance until the cache expires.
    //
    // Bounded on both count and wall-clock: this runs inside an admin HTTP request, and
    // an unbounded sequential retry over a large failed set would hold that request open
    // for minutes while hammering hosts that are already refusing us.
    const MAX_RETRIES = 6;
    const RETRY_DEADLINE_MS = 6000;
    const failed = wanted.filter((a) => !results.get(a)?.ok);
    if (failed.length > 0 && failed.length < wanted.length && !past()) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const retryDeadline = Math.min(
            Date.now() + RETRY_DEADLINE_MS,
            deadline === null ? Infinity : deadline
        );
        for (const address of failed.slice(0, MAX_RETRIES)) {
            if (Date.now() > retryDeadline) break;
            const retry = await getAddressSummary(address, config);
            if (retry.ok) results.set(address, retry);
        }
    }

    return results;
}

/**
 * Full balance picture for one address, used by the wallet view.
 *
 * Deliberately richer than getAddressStats: the wallet needs to distinguish confirmed
 * from unconfirmed money and to know whether an address has ever been used at all,
 * which is what the gap-limit scan decides on.
 *
 * Esplora hosts are tried first. A scan touches dozens of addresses, and putting
 * BlockCypher first would exhaust its free-tier quota and then fail the money paths
 * that genuinely depend on it.
 *
 * @returns {Promise<{ok: true, confirmed: number, unconfirmed: number, totalReceived: number,
 *   totalSent: number, txCount: number, provider: string} | {ok: false, reason: string}>}
 */
async function getAddressSummary(address, config) {
    // Esplora hosts ONLY — never BlockCypher. See the note in tryProviders: a scan would
    // otherwise spend the API quota that the money paths depend on.
    const result = await tryProviders(config, 'getAddressSummary', [address], {
        label: `address-summary ${address.slice(0, 12)}`,
        onlyProviders: ESPLORA_ONLY,
        useCooldown: true,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    return { ok: true, ...result.value, provider: result.provider };
}

/**
 * Unspent outputs for an address, used by the refund path and by the treasury.
 *
 * What comes back depends on which host answers, and the difference is load-bearing:
 * BlockCypher's implementation reads only `txrefs`, so it reports CONFIRMED outputs
 * only, while the Esplora hosts include mempool outputs with `confirmations: 0`. A
 * caller that has just spent and is holding its balance in unconfirmed change sees an
 * empty wallet if BlockCypher answers — which is why `opts` exists and why treasury.js
 * asks the Esplora hosts first. Callers that want the stricter, confirmed-only view can
 * simply keep the default order.
 *
 * @param {{onlyProviders?: string[], useCooldown?: boolean}} [opts] - passed through to
 *   tryProviders. Never pass a cooldown for anything that broadcasts; a read is fine.
 */
async function getUnspent(address, config, opts = {}) {
    const result = await tryProviders(config, 'getUnspent', [address], {
        label: `utxos ${address.slice(0, 12)}`,
        ...opts,
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    return { ok: true, utxos: result.value, provider: result.provider };
}

module.exports = {
    findTransaction,
    signedTxFate,
    mayHaveBeenAccepted,
    broadcastTransaction,
    findUtxoForAddress,
    getAddressStats,
    ESPLORA_ONLY,
    getAddressSummary,
    getAddressSummaries,
    getUnspent,
    SUMMARY_BATCH_SIZE,
    isOutputSpent,
    getPayerAddress,
    getTxStatus,
    classifyError,
};
