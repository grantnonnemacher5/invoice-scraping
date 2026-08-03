require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofdurham');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-04-07 ────────────────────────────
//
// Site: City of Durham Utility Billing at billpay.onlinebiller.com
// URL:  https://billpay.onlinebiller.com/ebpp/durhamub
//
// Login flow:
//   URL: https://billpay.onlinebiller.com/ebpp/durhamub/Login/Index
//   1. Fill input#Login (Login ID), input#Password (Password)
//   2. Click button#login-button (Login button)
//   3. Success: lands on /ebpp/durhamub/BillPay — "Pay My Bills" page
//      with all accounts listed.
//
// Dashboard (Pay My Bills page):
//   After login, ALL linked accounts are shown as rows on a single page.
//   Each account row is a div.item.invoice with key data attributes:
//     - data-id              → billID used in the PDF URL
//     - data-decryptrefrence → the 12-digit account number (typo is in their HTML)
//     - data-statementdate   → statement date in M/D/YYYY format
//
// PDF download flow (all in-browser):
//   1. Open a new Puppeteer page (shares session cookies with main page).
//   2. Set up response interception to capture application/pdf responses.
//   3. Navigate to /ebpp/durhamub/Invoice/PDF?billID[0]=DATA_ID&tsi=TSI_TOKEN
//      This endpoint returns a small HTML page with a JS redirect:
//        window.location.replace("https://docs.onlinebiller.com/documents.php?...")
//   4. The browser automatically follows the redirect. The docs.onlinebiller.com
//      server serves the actual PDF binary when accessed by a real browser.
//   5. The response interception captures the PDF buffer.
//   6. Save to disk, close the new page.
//
//   NOTE: axios/fetch from Node.js does NOT work for the docs.onlinebiller.com
//   endpoint — the server returns HTML instead of PDF for non-browser requests,
//   regardless of headers or URL encoding. Full browser navigation is required.
//
//   The tsi session token is found in <a> href attributes on the Pay My Bills page.

const customPuppeteerLaunchOptions = {
    __debug: debug,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: 'https://billpay.onlinebiller.com/ebpp/durhamub/Login/Index',
    usernameSelector: '#Login',
    passwordSelector: '#Password',
    loginButtonSelector: '#login-button',
    // .billpay is a class on the page body that appears immediately after login,
    // before all 14 account rows finish rendering. Using .item.invoice would
    // time out if the account list takes more than a few seconds to populate.
    loginSuccessSelector: '.billpay',
    // Bad credentials show a .alert.alert-warning div with text like:
    // "Unable to authenticate Login ID and Password combination..."
    badCredentialsSelector: '.alert.alert-warning',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(764);
    debug(`Found ${uniqueAccounts.length} unique login(s)`);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const acctNums = (loginAccount.acct_nums || []).map(n => String(n).trim());

        debug(`\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} (${acctNums.length} accounts) =====`);

        if (!acctNums.length) {
            debug('No accounts to process for this login, skipping');
            continue;
        }

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });

            await browserHelper.logIn(loginDetails);
            debug(`Logged in as ${loginAccount.online_access_username}`);

            await randomSleepDuration(debug, 2, 4);

            await scrapeLogin(browserHelper.page, loginAccount.online_access_username, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({
                online_access_username: loginAccount.online_access_username,
                screenshots: browserHelper.screenshotLog,
            }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====\n`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ──────────────────────────────────────

async function scrapeLogin(page, username, acctNums) {
    // 1. Wait for account rows to be present on the Pay My Bills page
    await page.waitForSelector('.item.invoice', { timeout: 30000 });

    // 2. Read all account rows from the DOM
    const accountRows = await page.evaluate(() => {
        const rows = document.querySelectorAll('.item.invoice');
        return Array.from(rows).map(r => ({
            dataId: r.getAttribute('data-id'),
            acctNum: r.getAttribute('data-decryptrefrence'),
            statementDate: r.getAttribute('data-statementdate'),
        }));
    });

    debug(`[${username}] Found ${accountRows.length} account rows on page`);

    // 3. Capture the tsi session token from page links
    let tsiToken = await page.evaluate(() => {
        const links = document.querySelectorAll('a[href*="tsi="]');
        for (const link of links) {
            const match = link.getAttribute('href').match(/tsi=([^&"]+)/);
            if (match) return match[1];
        }
        return null;
    });

    if (!tsiToken) {
        // Fallback: click View Invoice to open modal and get tsi from iframe src
        debug(`[${username}] No tsi in page links, clicking View Invoice to capture from modal`);
        tsiToken = await captureTsiFromModal(page, username);
        if (!tsiToken) {
            throw new Error('Could not capture tsi session token');
        }
    }

    debug(`[${username}] Captured tsi session token`);

    // 4. Filter to only the accounts we need
    const targetAccounts = accountRows.filter(row => acctNums.includes(row.acctNum));
    debug(`[${username}] Matched ${targetAccounts.length} of ${acctNums.length} desired accounts`);

    const foundAcctNums = accountRows.map(r => r.acctNum);
    const missingAccts = acctNums.filter(n => !foundAcctNums.includes(n));
    if (missingAccts.length) {
        debug(`[${username}] WARNING: Could not find these accounts on page: ${missingAccts.join(', ')}`);
    }

    // 5. Download PDF for each target account
    for (const account of targetAccounts) {
        debug(`[${username}] Processing account: ${account.acctNum}`);
        try {
            await downloadInvoicePdf(page, account, tsiToken, username);
        } catch (err) {
            debug(`[${username}][${account.acctNum}] Error: ${err.message}`);
            await savePuppeteerError({
                online_access_username: username,
                acct_num: account.acctNum,
                screenshots: browserHelper.screenshotLog,
            }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Fallback: capture tsi from modal iframe ─────────────────────────────────

async function captureTsiFromModal(page, username) {
    await page.evaluate(() => {
        const btn = document.querySelector('button.view.btn-as-link');
        if (btn) btn.click();
    });

    try {
        await page.waitForSelector('iframe[src*="Invoice/PDF"]', { timeout: 15000 });
    } catch (e) {
        debug(`[${username}] Modal iframe did not appear`);
        return null;
    }

    await randomSleepDuration(debug, 1, 2);

    const tsi = await page.evaluate(() => {
        const iframe = document.querySelector('iframe[src*="Invoice/PDF"]');
        if (!iframe) return null;
        const match = iframe.getAttribute('src').match(/tsi=([^&"]+)/);
        return match ? match[1] : null;
    });

    // Close modal
    await page.evaluate(() => {
        const closeBtn = document.querySelector('.modal-footer .btn-success');
        if (closeBtn) { closeBtn.click(); return; }
        const xBtn = document.querySelector('button.close[data-dismiss="modal"]');
        if (xBtn) xBtn.click();
    });
    await randomSleepDuration(debug, 1, 2);

    return tsi;
}

// ─── Download a single invoice PDF (all in-browser) ──────────────────────────
//
// Strategy:
//   1. Open new page in same browser context (shares session cookies)
//   2. Navigate to /Invoice/PDF → browser follows JS redirect → lands on
//      docs.onlinebiller.com viewer page (HTML page that embeds the PDF)
//   3. Extract the PDF URL from the viewer page DOM (embed/iframe/object/a)
//   4. Use in-browser fetch() to download the PDF binary — this works because
//      fetch runs in the browser with all cookies, CORS, and auth handled
//      natively. Puppeteer response.buffer() fails here because the browser's
//      PDF renderer consumes the body before we can read it.
//   5. Return bytes to Node, verify %PDF- header, save to disk.

async function downloadInvoicePdf(page, account, tsiToken, username) {
    const { dataId, acctNum, statementDate } = account;

    const billDate = formatDate(statementDate);
    if (!billDate) {
        debug(`[${username}][${acctNum}] Could not parse statement date: ${statementDate} — skipping`);
        return;
    }

    const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    debug(`[${username}][${acctNum}] Bill date: ${billDate}, billID: ${dataId}`);

    // ── 1. New page in the SAME incognito context (shares session cookies) ───
    const context = page.browserContext();
    const pdfPage = await context.newPage();
    await pdfPage.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });

    try {
        // ── 2. Navigate to /Invoice/PDF → viewer page on docs.onlinebiller.com ─
        //   Redirect chain: /Invoice/PDF returns HTML with window.location.replace()
        //   → docs.onlinebiller.com viewer page (HTML that embeds the PDF).
        //   The embedded PDF keeps network connections alive, so networkidle never
        //   fires. Use 'domcontentloaded' and wait for the redirect manually.
        const pdfPageUrl = `https://billpay.onlinebiller.com/ebpp/durhamub/Invoice/PDF?billID%5B0%5D=${dataId}&tsi=${encodeURIComponent(tsiToken)}`;
        debug(`[${username}][${acctNum}] Navigating to /Invoice/PDF...`);

        await pdfPage.goto(pdfPageUrl, { timeout: 30000, waitUntil: 'domcontentloaded' });

        // Wait for the JS redirect to docs.onlinebiller.com to complete
        try {
            await pdfPage.waitForFunction(
                () => window.location.hostname === 'docs.onlinebiller.com',
                { timeout: 15000 }
            );
        } catch (e) {
            debug(`[${username}][${acctNum}] Redirect did not happen. Current URL: ${pdfPage.url()}`);
        }

        // Give the viewer page time to render its DOM fully
        await randomSleepDuration(debug, 3, 5);

        const finalUrl = pdfPage.url();
        debug(`[${username}][${acctNum}] Landed on: ${finalUrl}`);

        // ── 3. Dump full page HTML so we can see how the PDF is embedded ─────
        const fullHtml = await pdfPage.content();
        debug(`[${username}][${acctNum}] Viewer page HTML (first 3000 chars):\n${fullHtml.substring(0, 3000)}`);

        // ── 4. Extract the PDF URL from the viewer page DOM ──────────────────
        const pdfUrl = await pdfPage.evaluate(() => {
            // Check for embed/object/iframe with PDF reference
            const embed = document.querySelector(
                'embed[type="application/pdf"], embed[src*="documents.php"]'
            );
            if (embed && embed.src) return { src: embed.src, tag: 'embed' };

            const obj = document.querySelector(
                'object[type="application/pdf"], object[data*="documents.php"]'
            );
            if (obj && obj.data) return { src: obj.data, tag: 'object' };

            const iframe = document.querySelector('iframe[src*="documents.php"]');
            if (iframe && iframe.src) return { src: iframe.src, tag: 'iframe' };

            // Download links
            const links = document.querySelectorAll('a[href*="documents.php"], a[href*=".pdf"], a[href*="download"]');
            for (const link of links) {
                if (link.href) return { src: link.href, tag: 'a', text: link.textContent.trim().substring(0, 50) };
            }

            // Fallback: any element referencing documents.php
            const any = document.querySelector(
                '[src*="documents.php"], [href*="documents.php"], [data*="documents.php"]'
            );
            if (any) return { src: any.src || any.href || any.getAttribute('data'), tag: any.tagName };

            // Last resort: search all elements for any PDF-related URLs
            const allEls = document.querySelectorAll('*');
            const found = [];
            for (const el of allEls) {
                const src = el.src || el.href || el.getAttribute('data') || '';
                if (src.includes('.pdf') || src.includes('documents.php')) {
                    found.push({ src, tag: el.tagName });
                }
            }
            if (found.length) return found[0];

            return null;
        });

        if (!pdfUrl) {
            debug(`[${username}][${acctNum}] Could not find PDF URL in viewer page DOM.`);
            return;
        }

        debug(`[${username}][${acctNum}] Found PDF via <${pdfUrl.tag}>: ${pdfUrl.src.substring(0, 150)}`);

        // ── 5. Fetch the PDF binary from within the browser ──────────────────
        //   fetch() runs inside the browser on docs.onlinebiller.com — same origin,
        //   same cookies, same auth. Avoids all Puppeteer response.buffer() issues.
        const pdfData = await pdfPage.evaluate(async (url) => {
            try {
                const response = await fetch(url, { credentials: 'include' });
                if (!response.ok) {
                    return { error: `HTTP ${response.status} ${response.statusText}` };
                }
                const contentType = response.headers.get('content-type') || '';
                const buffer = await response.arrayBuffer();
                return {
                    contentType,
                    size: buffer.byteLength,
                    bytes: Array.from(new Uint8Array(buffer)),
                };
            } catch (e) {
                return { error: e.message };
            }
        }, pdfUrl.src);

        if (pdfData.error) {
            debug(`[${username}][${acctNum}] In-browser fetch failed: ${pdfData.error}`);
            return;
        }

        debug(`[${username}][${acctNum}] Fetched ${pdfData.size} bytes (content-type: ${pdfData.contentType})`);

        const pdfBuffer = Buffer.from(pdfData.bytes);

        // ── 5. Verify and save ───────────────────────────────────────────────
        const header = pdfBuffer.slice(0, 5).toString('ascii');
        if (header !== '%PDF-') {
            debug(`[${username}][${acctNum}] Not a PDF (header: ${header}) — first 200 bytes: ${pdfBuffer.slice(0, 200).toString('utf8')}`);
            return;
        }

        await fs.writeFile(targetFilePath, pdfBuffer);
        debug(`[${username}][${acctNum}] ✓ Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);

    } catch (err) {
        debug(`[${username}][${acctNum}] Error: ${err.message}`);
        try {
            const content = await pdfPage.content();
            debug(`[${username}][${acctNum}] Page content at error (first 500 chars): ${content.substring(0, 500)}`);
        } catch (e) { /* ignore */ }
        throw err;
    } finally {
        await pdfPage.close().catch(() => {});
    }
}

// ─── Date helpers ─────────────────────────────────────────────────────────────

function formatDate(dateStr) {
    if (!dateStr) return null;

    // Handle "M/D/YYYY" format (from data-statementdate)
    const slashMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (slashMatch) {
        const [, m, d, y] = slashMatch;
        return `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}`;
    }

    // Handle "YYYY-MM-DD" format
    const dashMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dashMatch) {
        return dashMatch.slice(1).join('');
    }

    return null;
}

main();
