// backend/src/schema.js
//
// Every DDL statement in one place, with no side effects.
//
// database.js opens the real database file the moment it is required, and exits the
// process if it cannot. That makes it impossible to require from a test, so the external
// harnesses used to hand-write their own CREATE TABLE — which silently drifted from
// production and only surfaced when a query started referencing a column the test schema
// did not have. Both sides now read the schema from here, so they cannot disagree.

const CREATE_REQUESTS_SQL = `
    CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        address TEXT UNIQUE NOT NULL,
        derivationPath TEXT NOT NULL,
        "index" INTEGER UNIQUE NOT NULL,
        requiredAmountSatoshis INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_payment',
        createdAt TEXT NOT NULL,
        blockcypherHookId TEXT,
        paymentTxId TEXT,
        paymentReceivedSatoshis INTEGER,
        paymentConfirmationCount INTEGER,
        paymentConfirmedAt TEXT,
        opReturnTxId TEXT,
        opReturnTxHex TEXT
    );
`;

// Additive, idempotent column migrations applied on every boot.
// ALTER TABLE ADD COLUMN never rewrites or drops existing rows, and the
// "duplicate column name" error is the expected no-op on an already-migrated DB.
const REQUEST_COLUMN_MIGRATIONS = [
    'ADD COLUMN targetAddress TEXT',
    'ADD COLUMN feeRate INTEGER DEFAULT 2',
    'ADD COLUMN amountToSend INTEGER DEFAULT 0',
    // The BIP32 path of the change output, recorded so operator revenue is recoverable
    // from the seed directly rather than relying on a wallet's gap-limit scan finding a
    // sparsely-used change index.
    'ADD COLUMN changePath TEXT',
    'ADD COLUMN failureReason TEXT',
    'ADD COLUMN attemptCount INTEGER DEFAULT 0',
    'ADD COLUMN lastAttemptAt TEXT',
    // Refunds: refundAddress is the payer's address, captured from the payment tx.
    'ADD COLUMN refundAddress TEXT',
    'ADD COLUMN refundTxId TEXT',
    'ADD COLUMN refundedAt TEXT',
    // Kept separate from failureReason so a refund error never overwrites the
    // fulfilment diagnostic that the retry logic classifies against.
    'ADD COLUMN refundFailureReason TEXT',
    // Customer message left on a failed request, shown in the admin panel.
    'ADD COLUMN userFeedback TEXT',
    'ADD COLUMN userFeedbackAt TEXT',
    // When the operator dealt with that message — answered the customer, or decided it
    // needed no answer. The alert is raised from userFeedback alone, so before this
    // existed every message a customer ever left stayed in the warnings panel forever,
    // and a panel whose job is showing what needs attention filled with what does not.
    // The message itself is never cleared: this records that it was handled, and the
    // durable history keeps a FEEDBACK_ANSWERED event next to it.
    'ADD COLUMN userFeedbackAckAt TEXT',
    // Retention. Rows are archived rather than deleted, so the record of what a customer
    // asked for — and which address it was quoted at — survives forever. `status` is
    // deliberately NOT overwritten: archivedAt marks the row dead, status still says how
    // it died, which is the part worth studying later.
    'ADD COLUMN archivedAt TEXT',
    'ADD COLUMN archivedReason TEXT',
    // Kept separate from blockcypherHookId rather than nulling it. deleteWebhook has no
    // return value on any path — missing token, 204, 404 and a network error are all
    // indistinguishable `undefined` — so we can never know a hook is really gone, and
    // discarding the id would throw away the only handle to a possibly-live one.
    'ADD COLUMN webhooksRetiredAt TEXT',
    // Long-horizon redaction. The row survives — only its content is dropped, so a late
    // payment stays attributable to an address. messageBytes preserves the one thing
    // about the message worth studying after the text itself is gone.
    'ADD COLUMN redactedAt TEXT',
    'ADD COLUMN messageBytes INTEGER',
    // The public message wall.
    //
    // WARNING — `isPublic` ALREADY EXISTS IN PRODUCTION, as `INTEGER DEFAULT 1`, left over
    // from the pre-2.0 schema (the code went in a116ced; the column could not follow,
    // because ADD COLUMN cannot be undone). This migration therefore no-ops there with
    // "duplicate column name" and THE LIVE DEFAULT REMAINS 1, not the 0 written below.
    // A fresh database gets 0; the live one does not. Do not trust this default.
    //
    // Two things compensate, and both must stay:
    //   - routes/api.js writes isPublic explicitly on every intake, 0 or 1.
    //   - wall.js additionally requires `publicAt IS NOT NULL`, which is a genuinely new
    //     column and so cannot have inherited anything.
    // Changing the default here fixes nothing: SQLite cannot alter a column default
    // without rebuilding the table, and that is not worth doing to a money database.
    //
    // isPublic is the customer's own choice, taken at intake and never changed afterwards.
    // hiddenByAdmin is the operator's moderation override and is deliberately a SEPARATE
    // column: hiding a message must not overwrite what the customer asked for, so that
    // un-hiding restores their intent rather than guessing at it.
    //
    // Both default to 0, so every row that already exists stays off the wall. Messages
    // published before the wall existed were never offered the choice, and inferring
    // consent from silence is not a choice.
    'ADD COLUMN isPublic INTEGER DEFAULT 0',
    'ADD COLUMN hiddenByAdmin INTEGER DEFAULT 0',
    'ADD COLUMN publicAt TEXT',
    // WHO decided this message goes on the wall: 'customer' (they ticked the box at
    // intake) or 'operator' (we put it there).
    //
    // Not decoration. Messages published before the wall existed were never offered the
    // choice, and some of them are on the wall now because the operator decided they
    // should be. That is a legitimate call — the text is already permanently public on
    // the chain — but it is a different fact from a customer consenting, and the two must
    // not become indistinguishable. "Did this person agree to appear on our website?" is
    // a question worth being able to answer years later.
    'ADD COLUMN publicSource TEXT',
    // When the OP_RETURN transaction was seen in a block, and which one.
    //
    // A UI SIGNAL ONLY. Nothing in refund.js, reconcile.js or cleanup.js may branch on
    // it, and nothing may treat it as final: a one-block reorg un-mines a transaction,
    // and a column that quietly became a money decision would turn a reorg into a refund.
    // Its two legitimate readers are the customer's progress rail and the operator alert
    // for "broadcast days ago and still not mined".
    //
    // Deliberately NOT a new status value: wall.js filters on
    // `status = 'op_return_broadcasted'`, so an 'op_return_confirmed' status would empty
    // the public wall of every message the moment it got mined.
    'ADD COLUMN opReturnConfirmedAt TEXT',
    'ADD COLUMN opReturnBlockHeight INTEGER',
    // What `message` actually holds: 'text' (UTF-8, the only thing that existed before
    // this column) or an image mime type, in which case the column holds BASE64 and the
    // chain gets the decoded bytes.
    //
    // NULL means text. Deliberately not backfilled and deliberately not NOT NULL: every
    // row written before images existed is text, so NULL already carries the right
    // meaning, and payload.js normalises it. A backfill would rewrite a money database to
    // say something it already said.
    //
    // The consequence to keep in mind: for an image row, `Buffer.byteLength(message)` is
    // the base64 length and NOT what goes on chain. Nothing may price from it — see
    // payload.js byteLength().
    'ADD COLUMN payloadKind TEXT',
    // Lightning. See lightning.js for the whole lifecycle.
    //
    // paymentMethod is NULL for on-chain, the only thing that existed before, and
    // 'lightning' otherwise. Same reasoning as payloadKind: NULL already means the right
    // thing for every older row, so nothing is backfilled.
    //
    // A paid Lightning order also gets `paymentTxId = 'ln:<paymentHash>'`. That is not a
    // txid and is deliberately not one: `paymentTxId IS NOT NULL` is the definition of
    // "paid" in alerts.js, reconcile.js, cleanup.js, routes/admin.js and both cancel
    // guards, and an order paid over a rail that wrote nothing there was invisible to
    // every one of them. Anything that treats paymentTxId as a real transaction must
    // branch on paymentMethod first — and fails closed (an unparseable txid) if it forgets.
    'ADD COLUMN paymentMethod TEXT',
    'ADD COLUMN lnPaymentHash TEXT',
    'ADD COLUMN lnInvoice TEXT',
    'ADD COLUMN lnInvoiceExpiresAt TEXT',
    // The Lightning address the customer gave us for a refund, once their order failed.
    // There is no payer address to read off the chain for a Lightning payment, so this is
    // the only way the money can go back.
    'ADD COLUMN lnRefundAddress TEXT',
    // A treasury transaction that has been SIGNED but not yet confirmed as broadcast.
    //
    // Written before the broadcast, never after. treasury.js remembers signed bytes in
    // memory so a retry re-sends them rather than building a second transaction carrying
    // the same message — but memory does not survive a restart, and a crash between "the
    // network accepted it" and "we recorded it" is exactly when the retry would otherwise
    // rebuild from a chain view the first broadcast had already changed. Both confirm, the
    // message is published twice, and the treasury pays twice.
    'ADD COLUMN pendingTxId TEXT',
    'ADD COLUMN pendingTxHex TEXT',
    // The operator's own messages, and his family's. Technically ordinary orders — they
    // were quoted, paid and published like any other — but they are not revenue, and
    // counting them as such flatters every figure the service reports about itself.
    // Set by hand from the admin panel; nothing infers it, because nothing can.
    'ADD COLUMN operatorOwn INTEGER DEFAULT 0',
    // SatWire Christmas. NULL on every ordinary order; the id of a `gifts` row on a gift.
    //
    // This column, not a status and not a flag in config, is what makes a payment a gift:
    // every place that records a payment reads it and moves the row to 'gift_held' instead
    // of 'payment_confirmed', and nothing publishes from 'gift_held'. It is written by the
    // same INSERT that creates the row (queue.js), so there is no moment at which a gift
    // exists as an ordinary order.
    'ADD COLUMN giftId TEXT',
];

// The only index on `requests`.
//
// Every other query in this service is either keyed on the primary key or runs from a
// scheduled job where a table scan is fine. The wall is neither: it is public, it is
// unauthenticated, it is hit on every homepage render, and `requests` grows forever now
// that rows are archived rather than deleted. Left unindexed it is a full scan of a
// monotonically growing table on the same serialized handle the money paths use.
//
// Column order matches the wall's WHERE clause so SQLite can use the whole index.
// MUST be created after REQUEST_COLUMN_MIGRATIONS have run — three of these four columns
// arrive via ALTER TABLE.
const CREATE_REQUESTS_WALL_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_requests_wall
        ON requests (status, isPublic, hiddenByAdmin, archivedAt);
`;

// Durable, append-only history of what happened to each request.
//
// event_log.js is a 300-entry in-memory ring buffer of console.warn/error, wiped on every
// restart and not keyed by request — useful for glancing at the admin panel, useless for
// answering "what happened to this order?" a week later. This table is the answer to that.
//
// No FOREIGN KEY: PRAGMA foreign_keys is 0 on this database, so the clause would be inert
// and misleading. Rows are never deleted from `requests`, so there is nothing to cascade.
//
// Deliberately written only at lifecycle transitions, never per poll or per scan. The
// database runs in journal_mode=delete on the same serialized handle the money paths use,
// so every insert is its own fsync; a chatty event would slow down a transaction build.
const CREATE_REQUEST_EVENTS_SQL = `
    CREATE TABLE IF NOT EXISTS request_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        requestId TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail TEXT
    );
`;

const CREATE_REQUEST_EVENTS_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_request_events_request
        ON request_events (requestId, id);
`;

// Daily aggregate counts of named events — see src/counters.js.
//
// Not a money table and not analytics about people: there is no identifier of any kind in
// it, only "this event name happened N times on this UTC day". It exists because the
// `requests` table cannot answer what happened BEFORE a row was created, which is where
// two thirds of all orders are lost.
//
// The composite primary key is what makes the counter's UPSERT work: one row per day per
// event name, incremented in place, so the table grows by the number of event names per
// day and not by traffic.
const CREATE_DAILY_COUNTERS_SQL = `
    CREATE TABLE IF NOT EXISTS daily_counters (
        day TEXT NOT NULL,
        name TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, name)
    );
`;

const CREATE_WALLET_STATE_SQL = `
    CREATE TABLE IF NOT EXISTS wallet_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_derived_index INTEGER NOT NULL DEFAULT 0
    );
`;

// Upvotes on the public wall. One row per (message, voter), so the primary key IS the
// one-vote rule and a second vote from the same voter is an INSERT OR IGNORE no-op.
//
// Keyed on opReturnTxId, never the request id: the request id is a bearer capability
// (GET /api/request-status/:id is public) and the txid is what the wall already prints.
//
// `voter` is NOT an IP address. It is an HMAC of the client's address (an IPv6 one cut to
// its /64) under a random key that lives only in system_settings, truncated to 128 bits —
// see wall_votes.js. Nothing in this table can be turned back into an address without that
// key, and nothing else in the database is keyed on it.
//
// No FOREIGN KEY, for the reason request_events has none: foreign_keys is off on this
// database. A vote on a message that is later hidden stays in the table and is simply never
// shown — un-hiding brings it back with its votes, the same way it restores the customer's
// own choice.
const CREATE_WALL_VOTES_SQL = `
    CREATE TABLE IF NOT EXISTS wall_votes (
        opReturnTxId TEXT NOT NULL,
        voter TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (opReturnTxId, voter)
    );
`;

// SatWire Christmas: one row per gift card, next to the `requests` row that holds its
// money. See gifts.js for the lifecycle and CHRISTMAS_PLAN.md for the decisions.
//
// The MONEY STATE IS NOT HERE. Whether a gift is paid, held, claimed or returned is the
// `requests` row's status, like every other order, so there is one source of truth and the
// existing guards keep applying. This table holds what the order needs beyond that: what
// was bought, when the code works, and where a posted card goes.
//
//   claimHash, orderTokenHash   SHA-256 of the card's claim code and of the giver's order
//       link. The codes themselves are derived from the gift id under GIFT_CODE_SECRET and
//       are stored nowhere — a copy of this database cannot redeem or take back a gift.
//   giftSats / reserveSats / cardSats   the three parts of what the giver paid in bitcoin.
//       They add up to the request's requiredAmountSatoshis. cardSats is 0 when the card
//       was paid by credit card.
//   eurPerBtc   the rate cardSats was fixed at, so the quote can be explained later.
//   ship*       personal data, for option A only. Cleared once it is no longer needed
//       (cleanup.js); shipRedactedAt records that.
//
// No FOREIGN KEY, as everywhere in this schema: foreign_keys is off on this database.
const CREATE_GIFTS_SQL = `
    CREATE TABLE IF NOT EXISTS gifts (
        id TEXT PRIMARY KEY,
        requestId TEXT UNIQUE NOT NULL,
        createdAt TEXT NOT NULL,
        claimHash TEXT UNIQUE NOT NULL,
        orderTokenHash TEXT UNIQUE NOT NULL,
        cardOption TEXT NOT NULL,
        motif TEXT NOT NULL,
        lang TEXT NOT NULL,
        giftSats INTEGER NOT NULL,
        reserveSats INTEGER NOT NULL,
        cardSats INTEGER NOT NULL,
        cardEurCents INTEGER NOT NULL,
        shippingEurCents INTEGER NOT NULL,
        eurPerBtc REAL,
        cardPayment TEXT NOT NULL,
        cardPaidAt TEXT,
        stripeSessionId TEXT,
        redeemableFrom TEXT,
        expiresAt TEXT NOT NULL,
        heldAt TEXT,
        shipName TEXT,
        shipLine1 TEXT,
        shipLine2 TEXT,
        shipPostcode TEXT,
        shipCity TEXT,
        shipCountry TEXT,
        shipRedactedAt TEXT
    );
`;

// Additive column migrations for `gifts`, applied on every boot exactly like
// REQUEST_COLUMN_MIGRATIONS: "duplicate column name" is the expected no-op.
//
// Everything here RECORDS what happened to a gift. None of it is the money state — that is
// still the request row's status — with one exception that is a rule, not a state:
//
//   lockedAt   the giver's lock. A locked gift cannot be claimed (gift_claims.js checks it
//              in the same statement that takes the claim), so the giver can stop a lost
//              card at once and decide later whether to take the gift back.
//
//   claimedAt / claimMethod / claimDestination   who claimed it, and how
//   payoutRef / payoutFeeSats / payoutAt         a Lightning payout that LEFT our node:
//              'ln:<paymentHash>'. Once this is set the gift itself has been paid, and
//              nothing may ever pay it again — every claim and pull-back statement
//              requires it to be NULL.
//   payoutFailure   the last payout or return that did not go through, for the operator
//   returnedAt / returnDestination               a pull-back by the giver
const GIFT_COLUMN_MIGRATIONS = [
    'ADD COLUMN lockedAt TEXT',
    'ADD COLUMN claimedAt TEXT',
    'ADD COLUMN claimMethod TEXT',
    'ADD COLUMN claimDestination TEXT',
    'ADD COLUMN payoutRef TEXT',
    'ADD COLUMN payoutFeeSats INTEGER',
    'ADD COLUMN payoutAt TEXT',
    'ADD COLUMN payoutFailure TEXT',
    'ADD COLUMN returnedAt TEXT',
    'ADD COLUMN returnDestination TEXT',
    // The Stripe payment that paid for the card (stripe_card.js), for a refund by hand.
    'ADD COLUMN stripePaymentIntent TEXT',
    // Option A: when the operator put the printed card in the post. Its postal address is
    // cleared 60 days later (gifts.js redactFinishedShipping).
    'ADD COLUMN postedAt TEXT',
];

// Stripe webhook events that concerned one of our gift cards, by Stripe's own event id.
// Stripe delivers an event more than once — on a timeout, on a retry, sometimes for no
// reason — and this is what makes the second delivery a no-op before anything is looked
// up. It is NOT what keeps a card from being recorded as paid twice: the conditional
// UPDATE on gifts.cardPaidAt is. Events of the account's other product never get here.
const CREATE_STRIPE_EVENTS_SQL = `
    CREATE TABLE IF NOT EXISTS stripe_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        receivedAt TEXT NOT NULL,
        giftId TEXT,
        sessionId TEXT,
        outcome TEXT
    );
`;

const CREATE_SYSTEM_SETTINGS_SQL = `
    CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
`;

/**
 * Every statement needed to build the schema from nothing, in order. Used by the external
 * test harnesses so their throwaway databases match production exactly.
 */
function allStatements() {
    return [
        CREATE_REQUESTS_SQL,
        ...REQUEST_COLUMN_MIGRATIONS.map((m) => `ALTER TABLE requests ${m}`),
        // After the ALTERs: it indexes columns three of which they add.
        CREATE_REQUESTS_WALL_INDEX_SQL,
        CREATE_REQUEST_EVENTS_SQL,
        CREATE_REQUEST_EVENTS_INDEX_SQL,
        CREATE_WALLET_STATE_SQL,
        CREATE_SYSTEM_SETTINGS_SQL,
        CREATE_DAILY_COUNTERS_SQL,
        CREATE_WALL_VOTES_SQL,
        CREATE_GIFTS_SQL,
        ...GIFT_COLUMN_MIGRATIONS.map((m) => `ALTER TABLE gifts ${m}`),
        CREATE_STRIPE_EVENTS_SQL,
    ];
}

module.exports = {
    CREATE_REQUESTS_SQL,
    REQUEST_COLUMN_MIGRATIONS,
    CREATE_REQUESTS_WALL_INDEX_SQL,
    CREATE_REQUEST_EVENTS_SQL,
    CREATE_REQUEST_EVENTS_INDEX_SQL,
    CREATE_WALLET_STATE_SQL,
    CREATE_SYSTEM_SETTINGS_SQL,
    CREATE_DAILY_COUNTERS_SQL,
    CREATE_WALL_VOTES_SQL,
    CREATE_GIFTS_SQL,
    GIFT_COLUMN_MIGRATIONS,
    CREATE_STRIPE_EVENTS_SQL,
    allStatements,
};
