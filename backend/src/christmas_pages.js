// backend/src/christmas_pages.js
//
// SatWire Christmas: the four pages, and when they exist.
//
//   /christmas         the shop: design a card, see the price, order it
//   /christmas/order   the giver's order: pay, watch, lock, take back, print (option B)
//   /christmas/print   the print-at-home card, both sides, A5
//   /g                 where a card's QR code leads: the recipient redeems the gift
//
// Each is one static file with its styles and script inline. THE CODES ARE NEVER IN A PATH:
// the order link and the claim code travel in the URL fragment (`/g#<code>`), which a
// browser does not send to a server, so loading a page puts a code in no access log and
// no Referer header. The page reads the fragment and talks to /api/christmas.
//
// The switches are the API's: the shop needs CHRISTMAS_ENABLED, everything about a gift
// that already exists needs only the code secret. With the switch off a page is not
// "disabled" — it does not exist: a plain 404.
//
// Lives here rather than in server.js so that it can be tested: requiring server.js opens
// the production database and binds a port.

const path = require('path');
const fs = require('fs');

const PAGES = {
    '/christmas': { file: 'shop.html', selling: true, indexable: true },
    '/christmas/order': { file: 'order.html' },
    '/christmas/print': { file: 'print.html' },
    '/g': { file: 'claim.html' },
};

// Revalidated on every load, like every other document of the site: these pages change
// with a deploy, and they are small.
const { CACHE_REVALIDATE } = require('./http_hygiene');

/** True for any spelling of a path under /christmas/app/, where the page files live. */
function isTemplatePath(rawPath) {
    let decoded = String(rawPath || '');
    for (let i = 0; i < 3; i++) {
        try {
            const next = decodeURIComponent(decoded);
            if (next === decoded) break;
            decoded = next;
        } catch { return true; } // undecodable: not something to serve a file for
    }
    return /^\/+christmas\/+app(\/|$)/i.test(decoded.replace(/\\/g, '/'));
}

/**
 * Registers the page routes. Must be called BEFORE express.static is mounted on the
 * frontend directory: the page files sit inside it, and the first handler here keeps them
 * from being served as plain files, switch or no switch.
 */
function mount(app, config, frontendDir) {
    const dir = path.join(frontendDir, 'christmas', 'app');

    app.use((req, res, next) => {
        if (isTemplatePath(req.path)) return res.status(404).type('text/plain').send('Not found');
        next();
    });

    for (const [route, page] of Object.entries(PAGES)) {
        const file = path.join(dir, page.file);
        app.get(route, (req, res, next) => {
            const on = page.selling ? config.CHRISTMAS_ENABLED : config.CHRISTMAS_CONFIGURED;
            // Answered here rather than passed on: /christmas is also a directory of the
            // static files, and express.static would redirect to it instead of saying no.
            if (!on || !fs.existsSync(file)) return res.status(404).type('text/plain').send('Not found');
            res.setHeader('Cache-Control', CACHE_REVALIDATE);
            res.setHeader('Referrer-Policy', 'no-referrer');
            if (!page.indexable) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            res.sendFile(file);
        });
    }
}

module.exports = { PAGES, mount, isTemplatePath };
