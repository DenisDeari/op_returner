// backend/src/routes/mcp.js
//
// Stateless Streamable HTTP Model Context Protocol (MCP) endpoint mounted at /mcp.
// Allows AI agents (Claude, ChatGPT MCP connectors, Cursor, VS Code, Antigravity) to
// discover SatWire tools and create Lightning or on-chain OP_RETURN orders by URL
// with zero local install and zero authentication.
//
// MONEY-PATH INVARIANT: This router duplicates NO economic validation, UTXO logic,
// or database writes. Every order creation, status read, limits read, and wall read
// is forwarded to this process's own public /api/* routes over 127.0.0.1 with the
// caller's cf-connecting-ip header preserved, so routes/api.js enforces the exact
// same intake rate limiter, validateRequestParams, acquireIntakeLock, and
// PUBLIC_REQUEST_FIELDS whitelist.

const express = require('express');
const axios = require('axios');

const SERVER_INFO = Object.freeze({ name: 'satwire', version: '1.1.0' });
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26']);
const DEFAULT_PROTOCOL = '2025-03-26';

const TOOLS = Object.freeze([
    {
        name: 'satwire_get_limits',
        title: 'Get SatWire Limits & Pricing Config',
        description: 'Fetch live SatWire byte limits for text and images, minimum/maximum fee rate (sat/vB), flat service fee (3,000 sats), and Lightning Network availability.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        annotations: {
            title: 'Get SatWire Limits & Pricing Config',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: 'satwire_estimate_price',
        title: 'Estimate OP_RETURN Price in Sats',
        description: 'Estimate the total satoshi cost to permanently publish a UTF-8 message or SHA-256 hex digest into a Bitcoin OP_RETURN output via SatWire before creating an order.',
        inputSchema: {
            type: 'object',
            properties: {
                message: {
                    type: 'string',
                    description: 'UTF-8 message or 64-char SHA-256 file hash to embed in OP_RETURN (1 to 1,000 bytes).',
                },
                feeRate: {
                    type: 'number',
                    description: 'Bitcoin network fee rate in sat/vB (minimum 2). Defaults to 2.',
                },
                paymentMethod: {
                    type: 'string',
                    enum: ['lightning', 'onchain'],
                    description: 'Payment rail. Lightning adds a 4 vB treasury margin and broadcasts within seconds. Defaults to "lightning".',
                },
                targetAddress: {
                    type: 'string',
                    description: 'Optional recipient Bitcoin address to send sats to alongside the message.',
                },
                amountToSend: {
                    type: 'number',
                    description: 'Optional satoshis to send to targetAddress (0 or >= script dust limit: 546 sats for 1../3../42-char bc1q.., 573 sats for 62-char bc1q.. or bc1p..).',
                },
            },
            required: ['message'],
            additionalProperties: false,
        },
        annotations: {
            title: 'Estimate OP_RETURN Price in Sats',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: 'satwire_create_order',
        title: 'Create Bitcoin OP_RETURN Order',
        description: 'Create a SatWire order to permanently publish a UTF-8 message or SHA-256 timestamp into the Bitcoin blockchain via OP_RETURN. Returns a BOLT11 Lightning invoice or one-off Bitcoin address, exact satoshi amount, and requestId. No money moves until the invoice or address is paid.',
        inputSchema: {
            type: 'object',
            properties: {
                message: {
                    type: 'string',
                    description: 'UTF-8 text or SHA-256 digest to embed in OP_RETURN (1 to 1,000 bytes). Permanent and public once broadcast.',
                },
                paymentMethod: {
                    type: 'string',
                    enum: ['lightning', 'onchain'],
                    description: '"lightning" (instant broadcast after payment) or "onchain" (broadcast after 1 confirmation). Defaults to "lightning".',
                },
                feeRate: {
                    type: 'number',
                    description: 'Fee rate in sat/vB (minimum 2). Defaults to 2.',
                },
                isPublic: {
                    type: 'boolean',
                    description: 'Whether to show the message on the SatWire public wall. Note: the Bitcoin transaction itself is always public on-chain. Defaults to false.',
                },
                targetAddress: {
                    type: 'string',
                    description: 'Optional Bitcoin address to receive sats alongside the OP_RETURN output.',
                },
                amountToSend: {
                    type: 'number',
                    description: 'Optional satoshis to send to targetAddress (0 or >= dust limit for that address type).',
                },
                lnRefundAddress: {
                    type: 'string',
                    description: 'Optional Lightning address (user@domain) for automatic refund if a Lightning-paid order terminally fails.',
                },
            },
            required: ['message'],
            additionalProperties: false,
        },
        annotations: {
            title: 'Create Bitcoin OP_RETURN Order',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
    },
    {
        name: 'satwire_get_order_status',
        title: 'Check SatWire Order Status',
        description: 'Poll payment and Bitcoin broadcast status for an existing SatWire requestId. Returns status, opReturnTxId once broadcast, and block explorer / SatWire permalink URLs.',
        inputSchema: {
            type: 'object',
            properties: {
                requestId: {
                    type: 'string',
                    description: 'The requestId returned by satwire_create_order.',
                },
            },
            required: ['requestId'],
            additionalProperties: false,
        },
        annotations: {
            title: 'Check SatWire Order Status',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: 'satwire_list_public_wall',
        title: 'List Public On-Chain Messages',
        description: 'List recent public Bitcoin OP_RETURN messages published through SatWire.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: {
                    type: 'number',
                    description: 'Maximum number of messages to return (1 to 50). Defaults to 10.',
                },
            },
            additionalProperties: false,
        },
        annotations: {
            title: 'List Public On-Chain Messages',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
]);

function opReturnOutputVBytes(byteLen) {
    const pushPrefix = byteLen <= 75 ? 1 : byteLen <= 255 ? 2 : 3;
    const scriptLen = 1 + pushPrefix + byteLen;
    const varintLen = scriptLen < 253 ? 1 : 3;
    return 8 + varintLen + scriptLen;
}

function recipientSizing(address) {
    const a = String(address || '').trim();
    if (!a) return { vbytes: 0, dust: 0, type: 'none' };
    const lower = a.toLowerCase();
    if (lower.startsWith('bc1p')) return { vbytes: 43, dust: 573, type: 'P2TR' };
    if (lower.startsWith('bc1q') && a.length >= 60) return { vbytes: 43, dust: 573, type: 'P2WSH' };
    if (lower.startsWith('bc1q')) return { vbytes: 31, dust: 546, type: 'P2WPKH' };
    if (a.startsWith('3')) return { vbytes: 32, dust: 546, type: 'P2SH' };
    return { vbytes: 34, dust: 546, type: 'P2PKH' };
}

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id');
    res.setHeader('Cache-Control', 'no-store');
}

function createMcpRouter(config = {}) {
    const router = express.Router();
    const port = Number(config.PORT || 3000);
    const publicBase = String(config.PUBLIC_BASE_URL || 'https://satwire.io').replace(/\/+$/, '');
    const internalBase = `http://127.0.0.1:${port}`;
    const serviceFeeSats = Number(config.SERVICE_FEE_SATS || 3000);
    const minFeeRate = Number(config.MIN_FEE_RATE || 2);
    const maxTextBytes = Number(config.MAX_MESSAGE_BYTES || 1000);

    async function callApi(req, method, apiPath, data) {
        const headers = { Accept: 'application/json' };
        if (req.headers && req.headers['cf-connecting-ip']) {
            headers['cf-connecting-ip'] = req.headers['cf-connecting-ip'];
        }
        if (data !== undefined) headers['Content-Type'] = 'application/json';
        try {
            const resp = await axios({
                method,
                url: `${internalBase}${apiPath}`,
                headers,
                data,
                timeout: 15000,
                validateStatus: () => true,
            });
            if (resp.status >= 400) {
                const msg = (resp.data && (resp.data.error || resp.data.message)) || `HTTP ${resp.status}`;
                throw new Error(`SatWire API error (${resp.status}): ${msg}`);
            }
            return resp.data;
        } catch (err) {
            if (err && String(err.message || '').startsWith('SatWire API error')) throw err;
            throw new Error(`SatWire internal call failed: ${err.message || err}`);
        }
    }

    async function invokeTool(req, name, args = {}) {
        if (name === 'satwire_get_limits') {
            const limits = await callApi(req, 'GET', '/api/config/limits');
            return { service: 'SatWire', url: publicBase, serviceFeeSats, ...limits };
        }

        if (name === 'satwire_estimate_price') {
            const message = String(args.message || '');
            const byteLen = Buffer.byteLength(message, 'utf8');
            if (byteLen === 0) throw new Error('message must not be empty');
            if (byteLen > maxTextBytes) throw new Error(`message is ${byteLen} bytes, exceeding the ${maxTextBytes}-byte text limit`);
            const feeRate = Math.max(minFeeRate, Math.floor(Number(args.feeRate || minFeeRate)));
            const paymentMethod = args.paymentMethod === 'onchain' ? 'onchain' : 'lightning';
            const recip = recipientSizing(args.targetAddress);
            const amountToSend = args.targetAddress ? Math.floor(Number(args.amountToSend || 0)) : 0;
            if (args.targetAddress && amountToSend > 0 && amountToSend < recip.dust) {
                throw new Error(`amountToSend (${amountToSend} sats) is below the ${recip.dust}-sat dust limit for ${recip.type}`);
            }
            const baseVBytes = 110 + opReturnOutputVBytes(byteLen) + (amountToSend > 0 ? recip.vbytes : 0);
            const estimatedVBytes = baseVBytes + (paymentMethod === 'lightning' ? 4 : 0);
            const networkFeeSats = estimatedVBytes * feeRate;
            return {
                messageBytes: byteLen,
                paymentMethod,
                feeRateSatPerVB: feeRate,
                estimatedVBytes,
                serviceFeeSats,
                networkFeeSats,
                amountToSendSats: amountToSend,
                estimatedTotalSats: serviceFeeSats + networkFeeSats + amountToSend,
                note: 'Approximate local quote; satwire_create_order returns the authoritative server invoice/address amount.',
            };
        }

        if (name === 'satwire_create_order') {
            const message = String(args.message || '');
            if (!message.trim()) throw new Error('message must not be empty');
            const body = {
                message,
                paymentMethod: args.paymentMethod === 'onchain' ? 'onchain' : 'lightning',
                feeRate: Math.max(minFeeRate, Math.floor(Number(args.feeRate || minFeeRate))),
                isPublic: Boolean(args.isPublic),
            };
            if (args.targetAddress) {
                body.targetAddress = String(args.targetAddress).trim();
                body.amountToSend = Math.floor(Number(args.amountToSend || 0));
            }
            if (args.lnRefundAddress) {
                body.lnRefundAddress = String(args.lnRefundAddress).trim();
            }
            const created = await callApi(req, 'POST', '/api/message-request', body);
            return {
                ...created,
                statusEndpoint: created.requestId ? `${publicBase}/api/request-status/${created.requestId}` : undefined,
            };
        }

        if (name === 'satwire_get_order_status') {
            const id = String(args.requestId || '').trim();
            if (!id) throw new Error('requestId is required');
            const status = await callApi(req, 'GET', `/api/request-status/${encodeURIComponent(id)}`);
            const txid = status.opReturnTxId || null;
            return {
                ...status,
                mempoolUrl: txid ? `https://mempool.space/tx/${txid}` : null,
                satwirePermalink: txid && status.isPublic ? `${publicBase}/m/${txid}` : null,
            };
        }

        if (name === 'satwire_list_public_wall') {
            const limit = Math.min(50, Math.max(1, Math.floor(Number(args.limit || 10))));
            const wall = await callApi(req, 'GET', '/api/wall');
            const list = Array.isArray(wall.messages) ? wall.messages : (Array.isArray(wall) ? wall : []);
            return {
                total: list.length,
                messages: list.slice(0, limit).map((m) => ({
                    txid: m.opReturnTxId,
                    kind: m.payloadKind || 'text',
                    message: m.payloadKind === 'image' ? '[on-chain image]' : m.message,
                    publishedAt: m.publishedAt,
                    votes: m.votes || 0,
                    permalink: m.opReturnTxId ? `${publicBase}/m/${m.opReturnTxId}` : null,
                })),
            };
        }

        throw new Error(`Unknown tool: ${name}`);
    }

    async function handleRpc(req, msg) {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
        }
        const { id, method, params } = msg;
        if (id === undefined || id === null) return null; // JSON-RPC notification

        if (method === 'initialize') {
            const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
            const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: SERVER_INFO,
                    instructions: `SatWire (${publicBase}) publishes UTF-8 text or SHA-256 document hashes permanently in Bitcoin OP_RETURN outputs via Lightning or on-chain Bitcoin with no account required.`,
                },
            };
        }
        if (method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }
        if (method === 'tools/list') {
            return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
        }
        if (method === 'tools/call') {
            const toolName = params && params.name;
            const toolArgs = (params && params.arguments) || {};
            try {
                const output = await invokeTool(req, toolName, toolArgs);
                return {
                    jsonrpc: '2.0',
                    id,
                    result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] },
                };
            } catch (err) {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: err.message || String(err) }],
                    },
                };
            }
        }
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
        };
    }

    router.options('/', (req, res) => {
        setCorsHeaders(res);
        return res.status(204).end();
    });

    router.get('/', (req, res) => {
        setCorsHeaders(res);
        res.setHeader('Allow', 'POST, OPTIONS');
        return res.status(405).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed: stateless Streamable HTTP MCP endpoint accepts POST.' },
            id: null,
        });
    });

    router.delete('/', (req, res) => {
        setCorsHeaders(res);
        res.setHeader('Allow', 'POST, OPTIONS');
        return res.status(405).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed: stateless Streamable HTTP MCP endpoint has no sessions.' },
            id: null,
        });
    });

    router.post('/', async (req, res) => {
        setCorsHeaders(res);
        const body = req.body;
        if (!body || typeof body !== 'object') {
            return res.status(400).json({
                jsonrpc: '2.0',
                error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object or array.' },
                id: null,
            });
        }
        if (Array.isArray(body)) {
            if (body.length === 0 || body.length > 20) {
                return res.status(400).json({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid batch size (1 to 20 items).' },
                    id: null,
                });
            }
            const results = (await Promise.all(body.map((item) => handleRpc(req, item)))).filter((r) => r !== null);
            if (results.length === 0) return res.status(202).end();
            return res.status(200).json(results);
        }
        const reply = await handleRpc(req, body);
        if (reply === null) return res.status(202).end();
        return res.status(200).json(reply);
    });

    return router;
}

module.exports = createMcpRouter;
module.exports.TOOLS = TOOLS;
module.exports.SERVER_INFO = SERVER_INFO;
