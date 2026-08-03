require("dotenv").config();
const debug = require('debug')('ep-scraper:paymentus');
const path = require('path');
const fs = require('fs').promises;
const axios = require('axios');
const https = require('https');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

// ─── Verified via Chrome inspection on 2026-03-23 ────────────────────────────
//
// Platform: Paymentus Customer Portal — shared across all utilities
// Auth: Cookie-based session, reCAPTCHA v3 (invisible) on login
//
// Login flow (same UI for all utilities):
//   URL: https://ipn*.paymentus.com/cp/{utilityCode}
//   1. Fill input[type="text"] (Email), input[type="password"]
//   2. Click button[type="submit"] ("Login")
//   3. reCAPTCHA v3 runs silently in background (~10-15 sec)
//   4. Success: lands on landing.action, shows .accountItem cards
//
// Per-account flow:
//   1. On landing page, find all .accountItem cards
//   2. Extract account number from h2: "Utility Bill # {acctNum}"
//   3. Match against DB acct_nums (exact | suffix | contains)
//   4. Click "View Bill History" link in matching card (via evaluate)
//   5. On bill history page: table rows = [acctNum, date, "View Bill" link]
//   6. First data row = most recent bill
//   7. "View Bill" href → solsearcher.dataprose.com (direct PDF, no auth needed)
//   8. Download via axios, save as Paymentus_{acctNum}_{YYYYMMDD}.pdf
//   9. Navigate back to landing.action for next account
//
// Account number matching (Sugar Land UI shows "50397-65590" for DB acct "65590"):
//   - Exact: uiAcct === dbAcct
//   - Suffix: uiAcct ends with "-{dbAcct}" or uiAcct ends with dbAcct
//   - Contains: uiAcct includes dbAcct

const vendor = 'Paymentus';

// ─── Utility Config ───────────────────────────────────────────────────────────
// Each Paymentus utility has its own portal URL (utility code in path)
// Add new utilities here as needed — no code changes required elsewhere
const UTILITY_CONFIG = [
    { utilityCompanyId: 1729, loginUrl: 'https://ipn.paymentus.com/cp/sxan',  label: 'City of Sugar Land' },
    { utilityCompanyId: 1248, loginUrl: 'https://ipn4.paymentus.com/cp/nile', label: 'City of Niles' },
    { utilityCompanyId: 1415, loginUrl: 'https://ipn2.paymentus.com/cp/winv', label: 'Winchester Public Utilities' },
    { utilityCompanyId: 331,  loginUrl: 'https://ipn.paymentus.com/cp/hnro',  label: 'County of Henrico' },
    { utilityCompanyId: 26,   loginUrl: 'https://ipn4.paymentus.com/cp/sprs', label: 'St Paul Regional Water Services' },
    { utilityCompanyId: 1123,   loginUrl: 'https://ipn2.paymentus.com/cp/fbem', label: 'French Broad Electric' },
];

// ─── Browser Setup ─────────────────────────────────────────────────────────────
// Stealth: avoids bot-detection signals (navigator, webdriver flag, etc.)
// reCAPTCHA solver: handles reCAPTCHA v2/v3 via 2captcha (TWO_CAPTCHA_API_KEY env var)
// rebrowser engine: closes the Runtime.Enable CDP leak that vanilla stealth misses —
//       this is what Datadome (French Broad) and reCAPTCHA v3 behavioral scoring key on.
// Note: do NOT set __customUserAgent alongside stealth — stealth manages its own
//       consistent UA/fingerprint pair; mismatching them triggers additional checks.
//       __useDefaultUserAgent keeps that stealth-managed UA instead of letting logIn()
//       overwrite it with a random per-username UA (which breaks fingerprint consistency).
const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
    __useRebrowser: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

// Common real desktop viewports — picked at random per session so we don't present
// the same fixed window fingerprint every run. deviceScaleFactor kept at 1 (the
// overwhelmingly common value for these resolutions; a fixed DSF 2 at 1920w is rare).
const VIEWPORTS = [
    { width: 1920, height: 1080 },
    { width: 1536, height: 864 },
    { width: 1680, height: 1050 },
    { width: 1600, height: 900 },
    { width: 1440, height: 900 },
];
function randomViewport() {
    const v = VIEWPORTS[Math.floor(Math.random() * VIEWPORTS.length)];
    return { ...v, deviceScaleFactor: 1 };
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Override submitFormPromise to solve reCAPTCHA before clicking Login ───────
// Paymentus uses reCAPTCHA v3 (invisible) on all portals.
// This mirrors the LADWP pattern: solve first, then navigate + click.
browserHelper.submitFormPromise = async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving reCAPTCHA...");
        await this.page.solveRecaptchas();
        this.__debug("Solving reCAPTCHA... OK");
    }
    await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'networkidle0' }),
        this.elementClickUsingEvaluate(loginButtonSelector),
    ]);
};

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    for (const utilityConfig of UTILITY_CONFIG) {
        const { utilityCompanyId, loginUrl, label } = utilityConfig;
        debug(`\n\n===== Processing: ${label} (utility_company_id=${utilityCompanyId}) =====`);

        let uniqueAccounts;
        try {
            ({ uniqueAccounts } = await getAccounts(utilityCompanyId));
        } catch (err) {
            debug(`[${label}] Failed to fetch accounts: ${err.message}`);
            continue;
        }

        if (!uniqueAccounts.length) {
            debug(`[${label}] No accounts need processing — skipping`);
            continue;
        }
        debug(`[${label}] ${uniqueAccounts.length} unique login(s) to process`);

        for (const loginAccount of uniqueAccounts) {
            const { online_access_username, online_access_password, acct_nums } = loginAccount;
            debug(`\n\nSTART: ===== ${vendor} | ${online_access_username} | ${label} =====`);
            debug(`  acct_nums needing bills: ${JSON.stringify(acct_nums)}`);

            try {
                await browserHelper.getPage();
                await browserHelper.page.setViewport(randomViewport());

                const loginDetails = {
                    loginUrl,
                    usernameSelector:     'input[type="text"]',
                    passwordSelector:     'input[type="password"]',
                    loginButtonSelector:  'input[type="submit"]',
                    // .accountItem appears on the accounts landing page after successful login
                    loginSuccessSelector: '.accountItem',
                    badCredentialsSelector: '.error-message, [class*="error"][class*="login"]',
                    online_access_username,
                    online_access_password,
                };

                await browserHelper.logIn(loginDetails);
                debug(`[${online_access_username}] Logged in successfully`);

                await scrapeLoginSession(browserHelper.page, loginAccount, loginUrl);

            } catch (err) {
                debug(`[${online_access_username}] Fatal error: ${err.message}`);
                debug(err.stack);
                await savePuppeteerError({ online_access_username }, err);
            }

            await browserHelper.closeCurrentContext();
            debug(`END: ===== ${vendor} | ${online_access_username} | ${label} =====`);
            await randomSleepDuration(debug, 5, 10);
        }
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all target accounts for one login session ────────────────────────
async function scrapeLoginSession(page, loginAccount, loginUrl) {
    const { online_access_username, acct_nums } = loginAccount;

    // Wait for accounts page to render fully
    await page.waitForSelector('.accountItem', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 5);

    // Collect all account cards: {idx, uiAcctNum, hasLink}
    const accountCards = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.accountItem'));
        return cards.map((card, idx) => {
            const h2 = card.querySelector('h2');
            const h2Text = h2 ? h2.textContent.trim().replace(/\s+/g, ' ') : '';
            // e.g. "Utility Bill # 003697" or "Utility Bill # 50397-65590"
            const match = h2Text.match(/Utility Bill\s*#\s*([A-Za-z0-9\-]+)/);
            const uiAcctNum = match ? match[1] : h2Text;
            const link = Array.from(card.querySelectorAll('a')).find(
                a => a.textContent.trim() === 'View Bill History'
            );
            return { idx, uiAcctNum, hasLink: !!link };
        });
    });

    debug(`[${online_access_username}] ${accountCards.length} account card(s) on page: ${accountCards.map(c => c.uiAcctNum).join(', ')}`);

    for (const card of accountCards) {
        if (!card.hasLink) {
            debug(`[${online_access_username}] Card "${card.uiAcctNum}": no View Bill History link — skipping`);
            continue;
        }

        // Match this card's account number to a DB acct_num that needs a bill
        const matchedDbAcctNum = findMatchingAcctNum(card.uiAcctNum, acct_nums);
        if (!matchedDbAcctNum) {
            debug(`[${online_access_username}] Card "${card.uiAcctNum}": not in acct_nums list — skipping`);
            continue;
        }
        debug(`[${online_access_username}] Card "${card.uiAcctNum}" → DB acct_num: "${matchedDbAcctNum}"`);

        try {
            await processAccountCard(page, card.idx, matchedDbAcctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${matchedDbAcctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username, acct_num: matchedDbAcctNum }, err);
        }

        // Navigate back to accounts landing page for the next card
        await navigateToLanding(page, loginUrl, online_access_username);
        await randomSleepDuration(debug, 4, 8);
    }
}

// ─── Click "View Bill History" for one card, then download ─────────────────────
async function processAccountCard(page, cardIdx, acctNum, username) {
    debug(`[${username}][${acctNum}] Clicking View Bill History (card #${cardIdx})...`);

    // Use evaluate to click (per project convention — human-like navigation)
    await page.evaluate((idx) => {
        const cards = Array.from(document.querySelectorAll('.accountItem'));
        if (!cards[idx]) throw new Error(`accountItem[${idx}] not found`);
        const link = Array.from(cards[idx].querySelectorAll('a')).find(
            a => a.textContent.trim() === 'View Bill History'
        );
        if (!link) throw new Error(`No "View Bill History" link in card ${idx}`);
        link.click();
    }, cardIdx);

    // Wait for bill history table
    await page.waitForSelector('tbody tr td', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 5);

    await downloadMostRecentBill(page, acctNum, username);
}

// ─── Download the most recent bill from the current bill history page ──────────
// Handles varying table structures across Paymentus utilities:
//   Sugar Land:    3 cols [Account, Date, View Bill]              date format "Feb 24, 2026"
//   Winchester:    8 cols [..., Bill Date, ..., View]             date format "2026-03-12"
//   French Broad:  4 cols [Account, Bill#, Bill Date, View Bill]  date in col 2
// Column count/ordering varies, so we scan every cell in the first data row and
// pick the first value parseBillDate accepts — no header-name or index assumptions.
async function downloadMostRecentBill(page, acctNum, username) {
    const firstRow = await page.evaluate(() => {
        // First data row: must have ≥ 2 <td>s AND contain a link.
        // Winchester uses <td> (not <th>) for its header row, which has no link — this filter skips it.
        const dataRows = Array.from(document.querySelectorAll('tbody tr')).filter(
            r => r.querySelectorAll('td').length >= 2 && r.querySelector('a')
        );
        if (!dataRows.length) return null;

        const cells = Array.from(dataRows[0].querySelectorAll('td'));
        const link = dataRows[0].querySelector('a');

        return {
            cellTexts: cells.map(c => c.textContent.trim()),
            // .href resolves relative URLs against the page origin (French Broad's
            // "view-external-bill.action?..." → "https://ipn2.paymentus.com/cp/view-external-bill.action?...")
            pdfUrl: link ? link.href : null,
        };
    });

    if (!firstRow) {
        debug(`[${username}][${acctNum}] No data rows in bill history table`);
        return;
    }
    if (!firstRow.pdfUrl) {
        debug(`[${username}][${acctNum}] No PDF URL found in first row`);
        return;
    }

    // Scan cells for the first one that parses as a valid date
    let billDateRaw = null;
    let billDate = null;
    for (const text of firstRow.cellTexts) {
        const parsed = parseBillDate(text);
        if (parsed) {
            billDateRaw = text;
            billDate = parsed;
            break;
        }
    }
    if (!billDate) {
        debug(`[${username}][${acctNum}] Could not parse date from any column: ${JSON.stringify(firstRow.cellTexts)}`);
        return;
    }
    debug(`[${username}][${acctNum}] Bill date: "${billDateRaw}" → ${billDate}`);

    const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // Skip if file already downloaded
    const alreadyExists = await fs.access(targetFilePath).then(() => true).catch(() => false);
    if (alreadyExists) {
        debug(`[${username}][${acctNum}] Already exists: ${targetFileName} — skipping`);
        return;
    }

    // Two delivery models:
    //   - Cross-origin (Sugar Land, Winchester, ...): public solsearcher.dataprose.com PDFs.
    //     Fetch from Node via axios. Browser-side fetch would be blocked by CORS.
    //   - Same-origin (French Broad, ...): Paymentus portal's view-external-bill.action proxy.
    //     Sits behind Datadome bot detection, which fingerprints the TLS handshake (JA3) and
    //     header order — so Node-side requests 403 even with valid cookies. Download from inside
    //     the browser via page.evaluate(fetch(...)), which carries the established Datadome trust,
    //     session cookies, and Referer for free.
    debug(`[${username}][${acctNum}] Downloading: ${targetFileName} from ${firstRow.pdfUrl.substring(0, 70)}...`);
    const pageOrigin = new URL(page.url()).origin;
    const pdfOrigin = new URL(firstRow.pdfUrl).origin;
    const sameOrigin = pageOrigin === pdfOrigin;

    let buffer;
    try {
        if (sameOrigin) {
            const base64 = await page.evaluate(async (url) => {
                const res = await fetch(url, { credentials: 'include' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const blob = await res.blob();
                return await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onloadend = () => {
                        const dataUrl = reader.result;
                        const idx = dataUrl.indexOf(',');
                        resolve(idx >= 0 ? dataUrl.slice(idx + 1) : '');
                    };
                    reader.onerror = () => reject(reader.error);
                    reader.readAsDataURL(blob);
                });
            }, firstRow.pdfUrl);
            buffer = Buffer.from(base64, 'base64');
        } else {
            // DataProse's server sends an incomplete certificate chain (missing intermediate CA),
            // causing "unable to get local issuer certificate" in Node.js. Browsers cache intermediates
            // so they don't hit this. We bypass TLS verification for this specific PDF download only.
            const response = await axios.get(firstRow.pdfUrl, {
                responseType: 'arraybuffer',
                timeout: 90000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'application/pdf,application/octet-stream,*/*',
                },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            });
            buffer = Buffer.from(response.data);
        }
    } catch (err) {
        debug(`[${username}][${acctNum}] PDF download error: ${err.message}`);
        throw err;
    }

    if (buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF too small (${buffer.length} bytes) — response may be an error page`);
        return;
    }

    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] ✓ Saved: ${targetFileName} (${buffer.length} bytes)`);
}

// ─── Navigate back to the accounts landing page ────────────────────────────────
// The base landing URL is /cp/landing.action on the same Paymentus instance.
// CSRF tokens are session-bound so navigating without one redirects to login —
// we use goBack() first (most reliable after link.click()), falling back to a
// direct goto if the history is stale.
async function navigateToLanding(page, loginUrl, username) {
    const landingBase = loginUrl.replace(/\/cp\/[^/]+$/, '/cp/landing.action');
    debug(`[${username}] Navigating back to accounts landing...`);

    try {
        await page.goBack({ waitUntil: 'networkidle2', timeout: 30000 });
        // Verify we actually landed on the accounts page
        const onAccounts = await page.$('.accountItem').catch(() => null);
        if (onAccounts) return;
        debug(`[${username}] goBack() didn't land on accounts page — trying direct navigation`);
    } catch (_) {
        debug(`[${username}] goBack() failed — trying direct navigation`);
    }

    // Fallback: navigate to landing.action (session cookie carries auth)
    await page.goto(landingBase, { waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('.accountItem', { timeout: 30000 });
}

// ─── Match UI account number to a DB acct_num ─────────────────────────────────
// Handles the following cases:
//   Sugar Land:  UI "50397-65590"    matches DB "65590"           (suffix after dash)
//   Winchester:  UI "003697"         matches DB "003697"          (exact)
//   Niles:       UI "116791000"      matches DB "116-7910-00"     (normalized: strip hyphens)
//   Henrico:     UI "0039698-01062161" matches DB "0039698-01062161" (exact)
function findMatchingAcctNum(uiAcctNum, acctNums) {
    if (!acctNums || !acctNums.length) return null;
    const uiNorm = uiAcctNum.replace(/-/g, '');
    for (const n of acctNums) {
        const s = String(n);
        if (
            uiAcctNum === s ||                    // exact match
            uiAcctNum.endsWith('-' + s) ||         // "50397-65590" ends with "-65590"
            uiAcctNum.endsWith(s) ||               // general suffix
            uiAcctNum.includes(s) ||               // contains (fallback)
            uiNorm === s.replace(/-/g, '')         // normalized: "116791000" === "116-7910-00" stripped → Niles
        ) {
            return s;
        }
    }
    return null;
}

// ─── Parse bill date string → "YYYYMMDD" ─────────────────────────────────────
// Handles:
//   "Feb 24, 2026"  (Sugar Land)  → "20260224"
//   "2026-03-12"    (Winchester)  → "20260312"
function parseBillDate(raw) {
    // ISO format: YYYY-MM-DD
    const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;

    // Month-name format: "Mon DD, YYYY"
    const MONTHS = {
        Jan: 1, Feb: 2, Mar: 3, Apr: 4,  May: 5,  Jun: 6,
        Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
    };
    const m = raw.match(/(\w{3})\s+(\d+),\s+(\d{4})/);
    if (!m || !MONTHS[m[1]]) return null;
    return `${m[3]}${String(MONTHS[m[1]]).padStart(2, '0')}${String(m[2]).padStart(2, '0')}`;
}

main();
