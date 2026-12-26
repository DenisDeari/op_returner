// backend/src/llms_txt.js
//
// /llms.txt — a concise, factual Markdown summary of SatWire for AI answer engines
// and crawlers (following the llmstxt.org convention). Side-effect free so tests can
// require it directly, and parameterised by config.js so stated fees and limits never
// drift from the live service.

function fmt(n) {
    return Number(n).toLocaleString('en-US');
}

/**
 * Renders the plain-text Markdown served at /llms.txt.
 *
 * @param {object} config backend/src/config
 */
function renderLlmsTxt(config = {}) {
    const baseUrl = String(config.PUBLIC_BASE_URL || 'https://satwire.io').replace(/\/+$/, '');
    const serviceFee = Number(config.SERVICE_FEE_SATS || 3000);
    const maxText = Number(config.MAX_MESSAGE_BYTES || 1000);
    const maxImage = Number(config.MAX_IMAGE_BYTES || 20000);
    const minFeeRate = Number(config.MIN_FEE_RATE || 2);

    return `# SatWire

> Publish a text message, picture, or SHA-256 file hash permanently in a Bitcoin OP_RETURN transaction output. No account, no signup, no wallet connection — pay a Lightning invoice or a one-off Bitcoin address.

## What SatWire Does

- **Text messages:** Up to ${fmt(maxText)} bytes of UTF-8 text embedded directly in a Bitcoin \`OP_RETURN\` output.
- **On-chain pictures:** Up to ${fmt(maxImage)} bytes, resized and re-encoded to WebP or JPEG locally in the user's browser. Original files and EXIF/GPS metadata never leave the device; the chain stores raw image bytes readable by any node or hex decoder without SatWire.
- **File timestamping (SHA-256):** Dropping any non-image file onto the composer computes its SHA-256 hash locally via Web Crypto so a proof-of-existence digest goes on-chain without uploading the file.
- **Message a Bitcoin address:** Optional \`+ Send sats too\` output pays a recipient Bitcoin address in the same transaction, validated against script-specific dust thresholds before quoting (546 sats for P2PKH / P2SH / P2WPKH; 573 sats for P2WSH / Taproot).

## Payment & Delivery

- **Lightning Network:** Instant invoice (valid 30 minutes). Transaction is broadcast within seconds of payment.
- **On-chain Bitcoin:** One-off derived address. Transaction is broadcast after 1 confirmation (~10 minutes on average).
- **Automatic refunds:** If publishing terminally fails, on-chain payments refund automatically to the sender's input address and Lightning payments refund to the customer-provided Lightning address.

## Pricing (in sats)

Every order costs two parts: a flat **${fmt(serviceFee)}-sat service fee** plus the **Bitcoin network fee** at the user's chosen fee rate (minimum ${minFeeRate} sat/vB).

- ~20 bytes (short line) at ${minFeeRate} sat/vB: 3,282 sats
- ~80 bytes (legacy limit) at ${minFeeRate} sat/vB: 3,404 sats
- ~200 bytes (paragraph) at ${minFeeRate} sat/vB: 3,644 sats
- ${fmt(maxText)} bytes (long text) at ${minFeeRate} sat/vB: 5,250 sats
- ~1,500 bytes (160x120 WebP image) at ${minFeeRate} sat/vB: ~6,250 sats
- ${fmt(maxImage)} bytes (1024x768 WebP image) at ${minFeeRate} sat/vB: 43,250 sats

## Pages

- [SatWire Composer & Public Wall (English)](${baseUrl}/): Compose text, images, or SHA-256 timestamps and browse public on-chain messages.
- [SatWire auf Deutsch (OP_RETURN Nachricht schreiben)](${baseUrl}/de): German overview, pricing in sats, Bitcoin Core v30 byte limits, and FAQ.
- [What is OP_RETURN?](${baseUrl}/what-is-op-return): Technical explainer covering Bitcoin Core v30's 100,000-byte relay policy, costs, and reading outputs.
- [How to Send a Message to a Bitcoin Address](${baseUrl}/send-a-message-to-a-bitcoin-address): Combining a dust-compliant payment with an OP_RETURN note.

## Public HTTP API

No API key is required for the public endpoints:

- \`POST /api/message-request\`: Quote and create an order (\`message\`, optional \`targetAddress\`, \`amountToSend\`, \`feeRate\`, \`isPublic\`, \`paymentMethod: "lightning"\`).
- \`GET /api/request-status/:id\`: Poll payment and broadcast status.
- \`DELETE /api/request/:id\`: Cancel an unpaid order.
- \`GET /api/wall\`: List public published messages.
- \`GET /api/config/limits\`: Current byte limits, fee floor, and Lightning availability.
- \`POST /mcp\` (${baseUrl}/mcp): Stateless Streamable HTTP Model Context Protocol (MCP) server for AI agents (no authentication or local install required).
`;
}

module.exports = { renderLlmsTxt };
