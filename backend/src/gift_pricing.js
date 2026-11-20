// backend/src/gift_pricing.js
//
// What a Christmas gift costs the giver, in sats. Pure arithmetic: no database, no network.
//
// A gift is paid for today and paid out later — up to a year later, to an address or a
// Lightning wallet nobody knows yet. The rule this service is built around still applies:
// NEVER TAKE MONEY FOR A TRANSACTION WE CANNOT BROADCAST. So the price is fixed now, for
// the most expensive way the recipient could later choose to be paid:
//
//   the recipient picks        what it costs then
//   -----------------------    ------------------------------------------------------
//   on-chain                   one transaction: the message, plus an output to them.
//                              Their address type is unknown, so the output is priced
//                              at the largest standard size (43 vBytes: P2TR / P2WSH).
//   Lightning                  phoenixd pays them (its fee: 0.4 % + 4 sat), and the
//                              message is published in a transaction of its own, with
//                              no recipient output.
//
// The RESERVE is the larger of the two, at the fee rate the giver chose. It is charged on
// top of the gift, so FEES NEVER REDUCE THE GIFT, and whatever a cheaper path leaves over
// stays with the service — there is no service fee on a gift besides.
//
// WHICH BUILDER, AND WHY IT MATTERS. An on-chain payment is later spent by
// op_return_creator.js; a Lightning payment leaves no UTXO, so the treasury builder
// (treasury.js) pays instead. Each is priced from ITS OWN estimate, safety margin
// included. queue.js quotes four vBytes below what op_return_creator.js spends and
// survives on the 3,000-sat service fee; a gift paid by credit card has no such cushion
// (the bitcoin payment is exactly gift + reserve), and a reserve one vByte short would
// fail `insufficient_payment` at claim time, a year after the money was taken.

const appConfig = require('./config');
const txSizing = require('./tx_sizing');
const treasury = require('./treasury');
const { estimateOpReturnTxVBytes } = require('./op_return_creator');

const ONCHAIN = 'onchain';
const LIGHTNING = 'lightning';

// A 34-byte witness script (OP_1 <32 bytes>), the shape of a P2TR output and the size of a
// P2WSH one: the largest of the five standard address types, and so the worst case for an
// address we have not been given yet. Only its length and its dust limit are ever used.
// The claim step must refuse any address whose output would be larger than this one.
const WORST_RECIPIENT_SCRIPT = Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 1)]);

/** The largest recipient output a gift is priced for, in vBytes. */
function worstRecipientVBytes() {
    return txSizing.outputVBytes(WORST_RECIPIENT_SCRIPT);
}

/** What phoenixd charges to pay `giftSats` out over Lightning. */
function lightningPayoutFee(giftSats, config = appConfig) {
    return Math.ceil((giftSats * config.GIFT_LN_FEE_PPM) / 1_000_000) + config.GIFT_LN_FEE_BASE_SATS;
}

/**
 * The size of the transaction that will publish the message, as its own builder prices it.
 *
 * @param {number} messageBytes  ON-CHAIN bytes, from payload.validate — never a string length
 * @param {'onchain'|'lightning'} paidOver  the rail the giver pays on, which decides the builder
 * @param {boolean} withRecipient  true for an on-chain claim (the gift is an output of it)
 */
function claimTxVBytes(messageBytes, paidOver, withRecipient) {
    const script = withRecipient ? WORST_RECIPIENT_SCRIPT : null;
    return paidOver === LIGHTNING
        ? treasury.estimateTreasuryVBytes(1, messageBytes, script)
        : estimateOpReturnTxVBytes(messageBytes, script);
}

/** The rate a transaction is actually built at: the giver's, never below the floor. */
function effectiveRate(feeRate, config = appConfig) {
    return Math.max(feeRate || config.DEFAULT_FEE_RATE, config.MIN_EFFECTIVE_FEE_RATE);
}

/**
 * The card's euro price in sats at a given rate, rounded UP — a card is never sold for a
 * fraction of a sat less than its price.
 */
function eurCentsToSats(eurCents, eurPerBtc) {
    if (!(eurPerBtc > 0)) throw new Error('eurPerBtc must be a positive number');
    return Math.ceil((eurCents / 100 / eurPerBtc) * 100_000_000);
}

/**
 * The whole price.
 *
 * `cardSats` is what the card (and postage) costs in sats when the giver pays everything
 * in bitcoin, and 0 when the card is paid by credit card.
 *
 * `treasuryCost` is only meaningful for a Lightning-paid gift: the most the treasury may
 * have to pay out for it, which is the on-chain claim — the gift itself plus that
 * transaction's fee. lightning.js canFund is asked for exactly this before an invoice
 * exists.
 */
function quote({ giftSats, messageBytes, feeRate, paidOver, cardSats = 0 }, config = appConfig) {
    const rate = effectiveRate(feeRate, config);
    const onchainClaimFee = claimTxVBytes(messageBytes, paidOver, true) * rate;
    const messageOnlyFee = claimTxVBytes(messageBytes, paidOver, false) * rate;
    const lnFee = lightningPayoutFee(giftSats, config);
    const reserveSats = Math.max(onchainClaimFee, messageOnlyFee + lnFee);
    return {
        feeRate: rate,
        giftSats,
        reserveSats,
        cardSats,
        onchainClaimFee,
        messageOnlyFee,
        lightningPayoutFee: lnFee,
        requiredAmountSatoshis: giftSats + reserveSats + cardSats,
        treasuryCost: giftSats + onchainClaimFee,
    };
}

/**
 * What a Lightning-paid gift row still asks of the treasury, read back from the row.
 *
 * A held gift keeps its amount in `amountToSend` with no `targetAddress` yet (gifts.js),
 * so the row alone is enough — no join. Counted at the on-chain claim's price for as long
 * as the row is unpublished: until the recipient chooses, that is what it may cost.
 */
function rowTreasuryCost(row, messageBytes, config = appConfig) {
    const rate = effectiveRate(row.feeRate, config);
    return (row.amountToSend || 0) + claimTxVBytes(messageBytes, LIGHTNING, true) * rate;
}

module.exports = {
    ONCHAIN,
    LIGHTNING,
    WORST_RECIPIENT_SCRIPT,
    worstRecipientVBytes,
    lightningPayoutFee,
    claimTxVBytes,
    effectiveRate,
    eurCentsToSats,
    quote,
    rowTreasuryCost,
};
