# SatWire (`satwire.io`)

**Write a message, picture, or SHA-256 file timestamp permanently into the Bitcoin blockchain via `OP_RETURN` — no account, no signup, no KYC.**

Live service: **[https://satwire.io](https://satwire.io/)** · **[Deutsch (`/de`)](https://satwire.io/de)** · **[What is OP_RETURN?](https://satwire.io/what-is-op-return)** · **[Message a Bitcoin Address](https://satwire.io/send-a-message-to-a-bitcoin-address)** · **[`/llms.txt`](https://satwire.io/llms.txt)**

---

## Features

- **Text up to 1,000 bytes:** Embedded directly as raw UTF-8 bytes in a standard Bitcoin `OP_RETURN` output (leveraging Bitcoin Core v30's expanded 100 KB relay limit).
- **Pictures up to 20,000 bytes:** Resized and encoded to WebP or JPEG locally in the browser — original photos and EXIF/GPS metadata never leave the user's device, and the raw image file itself lives on-chain (readable by any Bitcoin node or hex decoder without SatWire).
- **Local SHA-256 file timestamping (proof of existence):** Dropping any non-image file computes its SHA-256 digest client-side via Web Crypto and embeds the fingerprint on-chain without uploading the file.
- **Send sats alongside your message (`+ Send sats too`):** Optionally attach a payment to any Bitcoin address (`1…`, `3…`, `bc1q…`, `bc1p…`) validated against script-specific dust limits (**546 sats** for P2PKH/P2SH/P2WPKH, **573 sats** for P2WSH/Taproot) before quoting.
- **Lightning Network & On-Chain Bitcoin:**
  - **Lightning** (powered by `phoenixd`): Instant invoice (30-minute expiry), transaction broadcast within seconds of payment.
  - **On-chain:** One-off BIP84 derived address, transaction broadcast after 1 confirmation (~10 minutes).
- **Automatic refunds:** If publishing terminally fails, on-chain orders auto-refund to the sender's address and Lightning orders refund to the customer-provided Lightning address.
- **Public message wall & permalinks:** Optional opt-in display on [satwire.io](https://satwire.io/) with permanent `/m/<txid>` pages, interactive OP_RETURN hex X-ray, and anonymous upvotes.

## Pricing

Every order consists of a flat **3,000-sat service fee** plus the **Bitcoin network fee** at the fee rate you choose (minimum **2 sat/vB**):

| Content | On-chain size | Total at 2 sat/vB |
|---|---|---|
| Short line of text (~20 B) | 31 vB output | **3,282 sats** |
| Legacy 80-byte line | 92 vB output | **3,404 sats** |
| Paragraph (~200 B) | 212 vB output | **3,644 sats** |
| Long note (1,000 B) | 1,015 vB output | **5,250 sats** |
| Small WebP picture (160×120, ~1,500 B) | ~1,515 vB output | **~6,250 sats** |
| Large WebP picture (1024×768, 20,000 B) | 20,015 vB output | **43,250 sats** |

## Public HTTP API

No API key or account is required for public endpoints:

```bash
# 1. Check current byte limits, fee floor, and Lightning availability
curl -s https://satwire.io/api/config/limits

# 2. Create an order (returns a Lightning invoice or one-off Bitcoin address)
curl -s -X POST https://satwire.io/api/message-request \
  -H "Content-Type: application/json" \
  -d '{"message":"Hello Bitcoin","paymentMethod":"lightning","feeRate":2,"isPublic":true}'

# 3. Poll status until opReturnTxId is returned
curl -s https://satwire.io/api/request-status/<requestId>
```

| Method & Path | Description |
|---|---|
| `POST /api/message-request` | Quote and create an order (`message`, optional `paymentMethod`, `feeRate`, `isPublic`, `targetAddress`, `amountToSend`, `lnRefundAddress`). |
| `GET /api/request-status/:id` | Poll payment, broadcast `opReturnTxId`, and confirmation state. |
| `DELETE /api/request/:id` | Cancel an unpaid order. |
| `GET /api/wall` | List public published messages. |
| `GET /api/config/limits` | Current payload byte limits, fee floor/ceiling, and Lightning status. |

## AI Agent & MCP Integration

Connect Claude Code, Cursor, VS Code, or any MCP client directly to SatWire's stateless **Streamable HTTP MCP server** at `https://satwire.io/mcp` (zero local install, no authentication):

```bash
claude mcp add --transport http satwire https://satwire.io/mcp
```

Or run the zero-dependency stdio wrapper **[`DenisDeari/satwire-mcp`](https://github.com/DenisDeari/satwire-mcp)** locally:

```json
{
  "mcpServers": {
    "satwire": {
      "command": "npx",
      "args": ["-y", "github:DenisDeari/satwire-mcp"]
    }
  }
}
```

## Architecture & Engineering Highlights

- **Validate before taking money:** Every transaction output size, dust threshold (`backend/src/tx_sizing.js`), payload magic byte (`backend/src/payload.js`), and fee floor (`>= 2 sat/vB`) is computed from the exact `scriptPubKey` at intake before quoting a payment address or invoice.
- **Multi-provider broadcast resilience:** Every signed transaction broadcasts across `BlockCypher` → `mempool.space` → `blockstream.info` with `signedTxFate` tracking so signed bytes are never rebuilt blindly on timeout.
- **Self-hosted stack:** Node.js / Express + SQLite + `bitcoinjs-lib` + `phoenixd` (JVM build on ARM64 / Raspberry Pi 4) behind Docker Compose.
- **Operational documentation:** See [CLAUDE.md](./CLAUDE.md) for the full list of money-path invariants, failure-mode tests, and deployment procedures.
