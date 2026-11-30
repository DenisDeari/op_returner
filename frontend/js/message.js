// frontend/js/message.js
// Keepsake utilities for /m/<txid>: live block depth, copy link, PNG card export,
// print trigger, and byte-for-byte OP_RETURN script hex verification.
document.addEventListener('DOMContentLoaded', () => {
    'use strict';

    const root = document.getElementById('plaque-root');
    if (!root) return;

    const txid = root.dataset.txid || '';
    const blockHeight = parseInt(root.dataset.block || '', 10) || 0;
    const dateText = root.dataset.date || '';
    const payloadKind = root.dataset.kind || 'text/plain';
    const isImage = payloadKind === 'image/webp' || payloadKind === 'image/jpeg';

    const bodyEl = document.getElementById('plaque-body');
    const textEl = bodyEl ? bodyEl.querySelector('p') : null;
    const imgEl = bodyEl ? bodyEl.querySelector('img') : null;
    const rawText = textEl ? textEl.textContent : '';

    const plaqueDepth = document.getElementById('plaque-depth');
    const blockDepth = document.getElementById('block-depth');
    const shareCopy = document.getElementById('share-copy');
    const cardDownload = document.getElementById('card-download');
    const cardPrint = document.getElementById('card-print');
    const hexVerify = document.getElementById('hex-verify');
    const hexMeta = document.getElementById('hex-meta');
    const hexCode = document.getElementById('hex-code');
    const hexCopy = document.getElementById('hex-copy');

    const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

    function pushDataHex(len) {
        if (len <= 75) return len.toString(16).padStart(2, '0');
        if (len <= 255) return '4c' + len.toString(16).padStart(2, '0');
        const lo = (len & 0xff).toString(16).padStart(2, '0');
        const hi = ((len >> 8) & 0xff).toString(16).padStart(2, '0');
        return '4d' + lo + hi;
    }

    // --- Live Proof-of-Work confirmation depth -----------------------------
    if (blockHeight > 0) {
        fetch('/api/tip-height')
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
                const tip = Number(d && d.height);
                if (!Number.isInteger(tip) || tip < blockHeight) return;
                const confs = tip - blockHeight + 1;
                if (plaqueDepth) {
                    plaqueDepth.textContent = `Buried under ${confs.toLocaleString('en-US')} ${confs === 1 ? 'block' : 'blocks'}`;
                    plaqueDepth.hidden = false;
                }
                if (blockDepth) {
                    blockDepth.textContent = `· ${confs.toLocaleString('en-US')} confirmations`;
                    blockDepth.hidden = false;
                }
            })
            .catch(() => {});
    }

    // --- Verify raw OP_RETURN script ---------------------------------------
    let fullScriptHex = '';
    if (!isImage && rawText && hexVerify && hexCode) {
        const bytes = new TextEncoder().encode(rawText);
        const pushHex = pushDataHex(bytes.length);
        const dataHex = toHex(bytes);
        fullScriptHex = `6a${pushHex}${dataHex}`;

        if (hexMeta) {
            hexMeta.textContent = `${bytes.length.toLocaleString('en-US')} bytes · UTF-8`;
        }

        // Build via DOM nodes, never innerHTML.
        hexCode.textContent = '';
        const spanOp = document.createElement('span');
        spanOp.className = 'hx-op';
        spanOp.textContent = '6a';
        const spanPush = document.createElement('span');
        spanPush.className = 'hx-push';
        spanPush.textContent = pushHex;
        const spanData = document.createElement('span');
        spanData.className = 'hx-data';
        spanData.textContent = dataHex;
        hexCode.append(spanOp, ' ', spanPush, ' ', spanData);
        hexVerify.hidden = false;
    }

    if (hexCopy) {
        hexCopy.addEventListener('click', async () => {
            if (!fullScriptHex) return;
            try {
                await navigator.clipboard.writeText(fullScriptHex);
                hexCopy.textContent = 'Copied hex';
                setTimeout(() => { hexCopy.textContent = 'Copy script hex'; }, 1800);
            } catch { /* ignore */ }
        });
    }

    // --- Copy permalink ----------------------------------------------------
    if (shareCopy) {
        shareCopy.addEventListener('click', async () => {
            const label = shareCopy.querySelector('span');
            try {
                await navigator.clipboard.writeText(window.location.href);
                if (label) label.textContent = 'Copied link';
                setTimeout(() => { if (label) label.textContent = 'Copy link'; }, 1800);
            } catch { /* ignore */ }
        });
    }

    // --- Print archival certificate ----------------------------------------
    if (cardPrint) {
        cardPrint.addEventListener('click', () => window.print());
    }

    // --- Download high-res Keepsake PNG (client-side <canvas>) -------------
    function wrapLines(ctx, text, maxWidth, maxLines) {
        const paragraphs = String(text || '').split(/\r?\n/);
        const lines = [];
        for (const para of paragraphs) {
            if (!para.trim()) {
                lines.push('');
                continue;
            }
            const words = para.split(/\s+/);
            let cur = '';
            for (const word of words) {
                const candidate = cur ? `${cur} ${word}` : word;
                if (ctx.measureText(candidate).width <= maxWidth) {
                    cur = candidate;
                } else {
                    if (cur) lines.push(cur);
                    // Break oversized single token (like a raw txid/address) cleanly.
                    if (ctx.measureText(word).width > maxWidth) {
                        let chunk = '';
                        for (const ch of word) {
                            if (ctx.measureText(chunk + ch).width > maxWidth) {
                                lines.push(chunk);
                                chunk = ch;
                            } else {
                                chunk += ch;
                            }
                        }
                        cur = chunk;
                    } else {
                        cur = word;
                    }
                }
                if (lines.length >= maxLines) break;
            }
            if (cur && lines.length < maxLines) lines.push(cur);
            if (lines.length >= maxLines) break;
        }
        if (lines.length >= maxLines && paragraphs.join(' ').length > lines.join(' ').length) {
            lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, '…');
        }
        return lines;
    }

    function drawRoundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
    }

    function renderKeepsakeCanvas() {
        const W = 1200;
        const H = 720;
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext('2d');

        // Warm obsidian backdrop + subtle top amber glow
        ctx.fillStyle = '#08090b';
        ctx.fillRect(0, 0, W, H);
        const glow = ctx.createRadialGradient(W * 0.5, 40, 20, W * 0.5, 40, 620);
        glow.addColorStop(0, 'rgba(247, 147, 26, 0.16)');
        glow.addColorStop(1, 'rgba(247, 147, 26, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, W, H);

        // Framed inner plaque
        const pad = 54;
        const px = pad, py = pad, pw = W - pad * 2, ph = H - pad * 2;
        drawRoundRect(ctx, px, py, pw, ph, 24);
        const cardGrad = ctx.createLinearGradient(0, py, 0, py + ph);
        cardGrad.addColorStop(0, '#14161b');
        cardGrad.addColorStop(1, '#0d0f13');
        ctx.fillStyle = cardGrad;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
        ctx.stroke();

        // Top amber hairline
        const barGrad = ctx.createLinearGradient(px + 28, 0, px + pw - 28, 0);
        barGrad.addColorStop(0, 'rgba(247,147,26,0)');
        barGrad.addColorStop(0.5, 'rgba(255,182,77,0.85)');
        barGrad.addColorStop(1, 'rgba(247,147,26,0)');
        ctx.fillStyle = barGrad;
        ctx.fillRect(px + 28, py, pw - 56, 2);

        // Header: Block badge + Date
        ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, monospace';
        const badgeLabel = blockHeight > 0
            ? `BITCOIN BLOCK #${blockHeight.toLocaleString('en-US')}`
            : 'BITCOIN OP_RETURN';
        ctx.fillStyle = '#ffb64d';
        ctx.fillText(badgeLabel, px + 44, py + 58);

        ctx.textAlign = 'right';
        ctx.fillStyle = '#9ba3b2';
        ctx.font = '500 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(dateText, px + pw - 44, py + 58);
        ctx.textAlign = 'left';

        // Divider
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px + 44, py + 84);
        ctx.lineTo(px + pw - 44, py + 84);
        ctx.stroke();

        // Body (Image or Engraved Text)
        const bodyTop = py + 116;
        const bodyBottom = py + ph - 98;
        const bodyH = bodyBottom - bodyTop;
        const bodyW = pw - 88;

        if (isImage && imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
            const scale = Math.min(bodyW / imgEl.naturalWidth, bodyH / imgEl.naturalHeight);
            const dw = Math.round(imgEl.naturalWidth * scale);
            const dh = Math.round(imgEl.naturalHeight * scale);
            const dx = Math.round(px + (pw - dw) / 2);
            const dy = Math.round(bodyTop + (bodyH - dh) / 2);
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(imgEl, dx, dy, dw, dh);
        } else {
            const len = rawText.trim().length;
            const fontSize = len <= 65 ? 42 : len <= 140 ? 34 : len <= 300 ? 26 : 21;
            const lineHeight = Math.round(fontSize * 1.42);
            const maxLines = Math.max(2, Math.floor(bodyH / lineHeight));
            ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, Inter, Helvetica, Arial, sans-serif`;
            ctx.fillStyle = '#f0f2f5';
            const lines = wrapLines(ctx, rawText, bodyW, maxLines);
            const blockH = lines.length * lineHeight;
            let y = bodyTop + Math.max(fontSize, Math.round((bodyH - blockH) / 2) + fontSize * 0.85);
            for (const line of lines) {
                ctx.fillText(line, px + 44, y);
                y += lineHeight;
            }
        }

        // Footer divider
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.beginPath();
        ctx.moveTo(px + 44, py + ph - 76);
        ctx.lineTo(px + pw - 44, py + ph - 76);
        ctx.stroke();

        // Footer metadata
        ctx.font = '500 15px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = '#7c8594';
        const txLabel = txid ? `TX ${txid}` : '';
        ctx.fillText(txLabel, px + 44, py + ph - 36);

        ctx.textAlign = 'right';
        ctx.fillStyle = '#f7931a';
        ctx.font = '600 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText('satwire.io', px + pw - 44, py + ph - 36);
        ctx.textAlign = 'left';

        return canvas;
    }

    if (cardDownload) {
        cardDownload.addEventListener('click', () => {
            try {
                const canvas = renderKeepsakeCanvas();
                const url = canvas.toDataURL('image/png');
                const a = document.createElement('a');
                a.href = url;
                a.download = `satwire-${txid ? txid.slice(0, 8) : 'message'}.png`;
                document.body.appendChild(a);
                a.click();
                a.remove();
            } catch { /* canvas tainted or unavailable */ }
        });
    }
});
