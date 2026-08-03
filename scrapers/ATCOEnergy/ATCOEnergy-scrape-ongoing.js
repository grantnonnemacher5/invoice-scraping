require("dotenv").config();
const debug = require('debug')('ep-scraper:atcoenergy');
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
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-04-14 ────────────────────────────
//
// Site: Oracle APEX application at customer.atcoenergy.com (app id 109)
// One login may have access to multiple "Customer" entities (e.g. ATCO
// Investments Ltd, Altoma Investments Ltd), and each Customer may own
// multiple billing accounts. The `locating_instructions` field tells us
// which Customer to pick for a given acct_num, in the form:
//   "Select Customer: ATCO Investments Ltd"
//
// Login flow:
//   URL: https://customer.atcoenergy.com/f?p=109:LOGIN
//   1. Fill #P101_USERNAME (email) and #P101_PASSWORD
//   2. Click the "Login" anchor (href = javascript:apex.submit({request:'LOGIN'}))
//      — use evaluate-click so the apex.submit runs.
//   3. Success: lands on /f?p=109:1:{sessionId} — "Logout" link visible.
//
// Per-account flow:
//   1. Navigate to Account Information report:
//        /f?p=109:991300:{sessionId}:::991300::
//      Customer dropdown:     #P991300_PARTY_ID
//      Bill Account dropdown: #P991300_BILL_ACCT_ID   (options like
//                             "1000000639 - ATCO Investments Ltd. - Harvard")
//   2. Select Customer (by the name parsed from locating_instructions).
//      Wait for Bill Account dropdown to repopulate via APEX cascading LOV.
//   3. Select the Bill Account whose label starts with "{acctNum} - ".
//   4. Click "Continue" (anchor text = "Continue", href = javascript:apex.submit).
//   5. Invoice history table renders; the first row is the most recent bill.
//      Row cells: [Invoice #, Invoice Date, Due Date, Balance Fwd, Current, Total, PDF link, "Download All"]
//      The "PDF" anchor points at a page 900 modal URL with an encrypted
//      P900_INVOICE_ID value; GET that URL with session cookies returns
//      Content-Type: application/pdf directly.
//   6. Save as ATCOEnergy_{acctNum}_{YYYYMMDD}.pdf (from Invoice Date, else Due Date).

const UTILITY_COMPANY_ID = 1031;

const LOGIN_URL = "https://customer.atcoenergy.com/f?p=109:LOGIN";

// APEX session id lives in the URL; build page URLs relative to whatever the
// current page URL is so we always carry the valid session.
const ACCOUNT_INFO_PAGE_ID = '991300';

const SELECTORS = {
    // Login
    usernameInput:     '#P101_USERNAME',
    passwordInput:     '#P101_PASSWORD',
    // Login "button" is an anchor — we click via evaluate to run apex.submit
    loginAnchorQuery:  'a[href*="apex.submit"][href*="LOGIN"]',

    // Login success: Logout link is present only after authentication
    loginSuccess:      'a[href*="apex_authentication.logout"]',

    // Account Information page
    partySelect:       '#P991300_PARTY_ID',
    billAcctSelect:    '#P991300_BILL_ACCT_ID',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // ATCO Energy's locating_instructions contain "Select Customer: ..." — we
    // need that text to pick the right LOV entry, so pull full account rows.
    // getAccounts returns uniqueAccounts (per login) with .acct_nums; we also
    // need the per-account locating_instructions, which it does not include
    // directly. We therefore look them up after loading the dropdown options.
    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`Found ${uniqueAccounts.length} unique login(s) to process`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: UTILITY_COMPANY_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();
            await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });

            await loginToAtco(page, loginAccount.online_access_username, loginAccount.online_access_password);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error: ${err.message}`);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Log in to the APEX app ──────────────────────────────────────────────────

async function loginToAtco(page, username, password) {
    debug(`[${username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    await page.waitForSelector(SELECTORS.usernameInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    await page.type(SELECTORS.usernameInput, username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 10000 });
    await page.type(SELECTORS.passwordInput, password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}] Clicking Login (apex.submit)...`);
    // Per project rule: prefer clicking the visible link rather than calling
    // apex.submit directly, and always click via evaluate().
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((sel) => {
            const link = document.querySelector(sel);
            if (link) link.click();
        }, SELECTORS.loginAnchorQuery),
    ]);

    // Wait for the authenticated shell (Logout link)
    await page.waitForSelector(SELECTORS.loginSuccess, { timeout: 60000 });
    debug(`[${username}] Login confirmed — URL: ${page.url()}`);
}

// ─── Process all accounts for one login ──────────────────────────────────────

async function scrapeLogin(page, loginAccount) {
    const { online_access_username } = loginAccount;

    // Follow DirectEnergy's pattern: query the DB directly for each row's
    // locating_instructions rather than going through getAccounts (which
    // strips locating_instructions off the unique-account result).
    const rows = await db("utility_accounts")
        .where("utility_company_id", UTILITY_COMPANY_ID)
        .where("online_access_username", online_access_username)
        .where("status", "Active")
        .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

    debug(`[${online_access_username}] ${rows.length} DB row(s) loaded`);
    for (const r of rows) {
        debug(`[${online_access_username}]   acct=${r.acct_num}  locating_instructions="${r.locating_instructions}"`);
    }

    if (!rows.length) {
        debug(`[${online_access_username}] No accounts to scrape — skipping`);
        return;
    }

    // ── Prime the Account Information page and read the Customer LOV ──
    await navigateToAccountInfo(page);
    const partyOptions = await page.evaluate((sel) => {
        const s = document.querySelector(sel);
        if (!s) return [];
        return Array.from(s.options).map(o => ({ value: o.value, text: o.text.trim() }));
    }, SELECTORS.partySelect);

    debug(`[${online_access_username}] Customer options: ${JSON.stringify(partyOptions.map(o => o.text))}`);

    for (const row of rows) {
        const acctNum = String(row.acct_num).trim();
        const customerName = parseCustomerFromLocating(row.locating_instructions);
        debug(`[${online_access_username}][${acctNum}] Customer per locating_instructions: "${customerName || '(none)'}"`);

        try {
            await downloadLatestBillForAccount(page, acctNum, customerName, partyOptions, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// "Select Customer: ATCO Investments Ltd" (possibly followed by other text)
// → "ATCO Investments Ltd"
function parseCustomerFromLocating(locating) {
    if (!locating) return '';
    // Stop at end-of-line, period, or " and " (matching DirectEnergy's style)
    const m = locating.match(/Select\s+Customer:\s*([^\n\r.]+?)(?:\s+and\s+|\.|$)/i);
    if (!m) return '';
    return m[1].trim().replace(/[,.\s]+$/, '').trim();
}

// ─── Navigate to /f?p=109:991300:{sessionId}:::991300:: on the current page ──

async function navigateToAccountInfo(page) {
    // Build URL using current session id from the URL
    const currentUrl = page.url();
    // URL pattern: https://customer.atcoenergy.com/f?p=109:{pageId}:{sessionId}:...
    const m = currentUrl.match(/f\?p=109:[^:]*:([^:]+)/);
    const sessionId = m ? m[1] : '';
    const baseOrigin = new URL(currentUrl).origin;
    const target = `${baseOrigin}/f?p=109:${ACCOUNT_INFO_PAGE_ID}:${sessionId}:::${ACCOUNT_INFO_PAGE_ID}::`;

    // Prefer clicking the in-page "Account Information" link over direct nav
    // so we exercise human-style navigation (project rule). Fall back to goto.
    const clicked = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a'));
        const link = links.find(a => (a.textContent || '').trim() === 'Account Information');
        if (link) { link.click(); return true; }
        return false;
    });

    if (clicked) {
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null);
    } else {
        debug(`navigateToAccountInfo: falling back to direct navigation → ${target}`);
        await page.goto(target, { waitUntil: 'networkidle2', timeout: 60000 });
    }
    await page.waitForSelector(SELECTORS.partySelect, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);
}

// ─── Download the most recent bill PDF for a single account ──────────────────

async function downloadLatestBillForAccount(page, acctNum, customerName, partyOptions, username) {
    debug(`[${username}][${acctNum}] Processing account...`);

    // Make sure we're on the Account Info page with empty filters (fresh form)
    await navigateToAccountInfo(page);

    // ── 1. Decide which Customer LOV values to try ────────────────────────────
    // Preferred: exact/substring match on the name parsed from locating_instructions.
    // Fallback: try every customer option (skipping the empty placeholder) until
    // one of them populates a matching Bill Account in the cascading LOV. This
    // lets the scraper survive rows that have no locating_instructions.
    let partyValuesToTry = [];
    if (customerName) {
        const exact = partyOptions.find(o => o.text.toLowerCase() === customerName.toLowerCase());
        const fuzzy = partyOptions.find(o => o.text.toLowerCase().includes(customerName.toLowerCase())
                                          || customerName.toLowerCase().includes(o.text.toLowerCase()));
        const pick = exact || fuzzy;
        if (pick) {
            partyValuesToTry = [{ value: pick.value, text: pick.text }];
        } else {
            debug(`[${username}][${acctNum}] Customer "${customerName}" not in LOV — will try all customers`);
        }
    }
    if (!partyValuesToTry.length) {
        partyValuesToTry = partyOptions
            .filter(o => o.value && o.value !== '')
            .map(o => ({ value: o.value, text: o.text }));
    }

    // ── 2. Find the customer that exposes this bill account ──────────────────
    let billMatch = null;
    let chosenParty = null;
    for (const party of partyValuesToTry) {
        debug(`[${username}][${acctNum}] Selecting Customer "${party.text}" (value=${party.value})`);
        await setSelectValue(page, SELECTORS.partySelect, party.value);

        // APEX cascading LOV — wait for Bill Account options to repopulate
        await page.waitForFunction((sel) => {
            const s = document.querySelector(sel);
            if (!s) return false;
            // More than just the "- Select a Bill Account" placeholder
            return Array.from(s.options).filter(o => o.value && o.value !== '').length > 0;
        }, { timeout: 20000 }, SELECTORS.billAcctSelect).catch(() => null);
        await randomSleepDuration(debug, 1, 2);

        const billAcctOptions = await page.evaluate((sel) => {
            const s = document.querySelector(sel);
            return s ? Array.from(s.options).map(o => ({ value: o.value, text: o.text.trim() })) : [];
        }, SELECTORS.billAcctSelect);

        debug(`[${username}][${acctNum}] Bill Account options under "${party.text}": ${JSON.stringify(billAcctOptions.map(o => o.text))}`);

        billMatch = billAcctOptions.find(o => o.text.startsWith(acctNum + ' ') || o.text === acctNum);
        if (billMatch) {
            chosenParty = party;
            break;
        }
    }

    if (!billMatch) {
        throw new Error(`Bill account ${acctNum} not found in any Customer's LOV (tried: ${partyValuesToTry.map(p => p.text).join(', ')})`);
    }

    debug(`[${username}][${acctNum}] Using Customer "${chosenParty.text}", Bill Account "${billMatch.text}"`);
    await setSelectValue(page, SELECTORS.billAcctSelect, billMatch.value);
    await randomSleepDuration(debug, 1, 2);

    // 3. Click Continue (apex.submit) and wait for the invoice table to render
    debug(`[${username}][${acctNum}] Clicking Continue...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a'));
            const btn = links.find(a => (a.textContent || '').trim().toLowerCase() === 'continue');
            if (btn) btn.click();
        }),
    ]);

    await page.waitForFunction(() => {
        return Array.from(document.querySelectorAll('a'))
            .some(a => (a.textContent || '').trim() === 'PDF');
    }, { timeout: 30000 }).catch(() => null);
    await randomSleepDuration(debug, 1, 2);

    // 4. Grab the first invoice row (most recent) — href + date
    const firstBill = await page.evaluate(() => {
        const pdfLinks = Array.from(document.querySelectorAll('a'))
            .filter(a => (a.textContent || '').trim() === 'PDF');
        if (!pdfLinks.length) return null;
        const a = pdfLinks[0];
        const row = a.closest('tr');
        const cells = row ? Array.from(row.querySelectorAll('td')).map(td => (td.textContent || '').trim()) : [];
        return {
            href: a.href,
            invoiceNumber: cells[0] || '',
            invoiceDate:   cells[1] || '',
            dueDate:       cells[2] || '',
        };
    });

    if (!firstBill || !firstBill.href) {
        throw new Error(`No PDF link found in invoice table for account ${acctNum}`);
    }

    debug(`[${username}][${acctNum}] Latest bill: #${firstBill.invoiceNumber} invoice=${firstBill.invoiceDate} due=${firstBill.dueDate}`);

    // 5. Pick the filename date: invoice date preferred, fallback to due date, then invoice number
    const billDateStr = formatBillDate(firstBill.invoiceDate) || formatBillDate(firstBill.dueDate);
    const dateToken = billDateStr || (firstBill.invoiceNumber ? firstBill.invoiceNumber.replace(/[^\w-]/g, '') : '');
    if (!dateToken) throw new Error(`Cannot determine a date token for account ${acctNum}`);

    // 6. Fetch PDF using the authenticated session (APEX returns application/pdf)
    const pdfBuffer = await fetchPdfAsBuffer(page, firstBill.href);
    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(`PDF buffer too small (${pdfBuffer?.length ?? 0} bytes) for account ${acctNum}`);
    }

    const targetFileName = `${vendor}_${acctNum}_${dateToken}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
}

// ─── Set a <select> value and fire the events APEX listens on ───────────────
// Oracle APEX cascading LOV listens for the "change" event, but also uses
// jQuery's .trigger('change') internally. Setting .value directly and firing
// a native 'change' works in Chrome, but we also fire 'input' and, if jQuery
// is present, trigger the jQuery change handler — this matches how APEX
// submits the value back to the server for the cascading LOV AJAX call.
async function setSelectValue(page, selector, value) {
    await page.evaluate((sel, val) => {
        const s = document.querySelector(sel);
        if (!s) return;
        s.value = val;
        s.dispatchEvent(new Event('input',  { bubbles: true }));
        s.dispatchEvent(new Event('change', { bubbles: true }));
        try {
            if (window.apex && window.apex.jQuery) {
                window.apex.jQuery(s).trigger('change');
            } else if (window.jQuery) {
                window.jQuery(s).trigger('change');
            }
        } catch (e) { /* no-op */ }
    }, selector, value);
}

// ─── Format "16-MAR-2026" → "20260316" ───────────────────────────────────────

function formatBillDate(dateStr) {
    if (!dateStr) return null;
    const m = dateStr.match(/^(\d{1,2})-([A-Z]{3})-(\d{4})$/i);
    if (!m) {
        // Fall back to Date parsing (handles "Mar 16, 2026" etc.)
        const d = new Date(dateStr);
        if (!isNaN(d.getTime())) {
            const y = d.getFullYear();
            const mo = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            return `${y}${mo}${dd}`;
        }
        return null;
    }
    const months = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
                     JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
    const [, day, mon, year] = m;
    const mm = months[mon.toUpperCase()];
    if (!mm) return null;
    return `${year}${mm}${day.padStart(2, '0')}`;
}

// ─── Fetch a PDF URL using the page's session cookies ────────────────────────

async function fetchPdfAsBuffer(page, pdfUrl) {
    try {
        const base64 = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, pdfUrl);
        return Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`fetchPdfAsBuffer failed: ${e.message}`);
        throw e;
    }
}

main();
