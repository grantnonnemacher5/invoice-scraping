require("dotenv").config();
const debug = require('debug')('ep-scraper:paymentus');
const path = require('path');
const fs = require('fs').promises;
const axios = require('axios');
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
];

// ─── Browser Setup ─────────────────────────────────────────────────────────────
// Stealth: avoids bot-detection signals (navigator, webdriver flag, etc.)
// reCAPTCHA solver: handles reCAPTCHA v2/v3 via 2captcha (TWO_CAPTCHA_API_KEY env var)
// Note: do NOT set __customUserAgent alongside stealth — stealth manages its own
//       consistent UA/fingerprint pair; mismatching them triggers additional checks.
const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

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
                await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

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
    await randomSleepDuration(debug, 2, 3);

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
        await randomSleepDuration(debug, 3, 5);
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
    await randomSleepDuration(debug, 2, 3);

    await downloadMostRecentBill(page, acctNum, username);
}

// ─── Download the most recent bill from the current bill history page ──────────
// Handles two table structures:
//   Sugar Land: 3 cols [Account, Date, View Bill]      date in col 1, format "Feb 24, 2026"
//   Winchester: 8 cols [..., Bill Date, ..., View]     date found via "Bill Date" header, format "2026-03-12"
async function downloadMostRecentBill(page, acctNum, username) {
    const firstRow = await page.evaluate(() => {
        // Locate "Bill Date" header cell to determine date column index dynamically
        const allRows = Array.from(document.querySelectorAll('tr'));
        const headerRow = allRows.find(r =>
            Array.from(r.querySelectorAll('td, th')).some(c => c.textContent.trim() === 'Bill Date')
        );
        const headerCells = headerRow
            ? Array.from(headerRow.querySelectorAll('td, th')).map(c => c.textContent.trim())
            : [];
        const billDateIdx = headerCells.indexOf('Bill Date'); // -1 if not found → fall back to col 1

        // First data row: must have ≥ 2 <td>s AND contain a link.
        // Winchester uses <td> (not <th>) for its header row, which has no link — this filter skips it.
        const dataRows = Array.from(document.querySelectorAll('tbody tr')).filter(
            r => r.querySelectorAll('td').length >= 2 && r.querySelector('a')
        );
        if (!dataRows.length) return null;

        const cells = Array.from(dataRows[0].querySelectorAll('td'));
        const link = dataRows[0].querySelector('a');
        const dateIdx = billDateIdx >= 0 ? billDateIdx : 1; // default col 1 for Sugar Land

        return {
            billDateRaw: cells[dateIdx] ? cells[dateIdx].textContent.trim() : '',
            pdfUrl: link ? link.getAttribute('href') : null,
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

    // Parse "Feb 24, 2026" → "20260224"
    const billDate = parseBillDate(firstRow.billDateRaw);
    if (!billDate) {
        debug(`[${username}][${acctNum}] Could not parse date: "${firstRow.billDateRaw}"`);
        return;
    }
    debug(`[${username}][${acctNum}] Bill date: "${firstRow.billDateRaw}" → ${billDate}`);

    const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // Skip if file already downloaded
    const alreadyExists = await fs.access(targetFilePath).then(() => true).catch(() => false);
    if (alreadyExists) {
        debug(`[${username}][${acctNum}] Already exists: ${targetFileName} — skipping`);
        return;
    }

    // Paymentus/DataProse PDFs are served publicly — no session auth needed
    debug(`[${username}][${acctNum}] Downloading: ${targetFileName} from ${firstRow.pdfUrl.substring(0, 70)}...`);
    let buffer;
    try {
        const response = await axios.get(firstRow.pdfUrl, {
            responseType: 'arraybuffer',
            timeout: 90000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/pdf,application/octet-stream,*/*',
            },
        });
        buffer = Buffer.from(response.data);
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
