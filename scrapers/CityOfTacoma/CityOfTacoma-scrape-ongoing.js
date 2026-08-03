require("dotenv").config();
const debug = require('debug')('ep-scraper:cityoftacoma');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── City of Tacoma Public Utilities (myaccount.mytpu.org) ───────────────────
//
// Platform: VertexOne ("eportal") Angular SPA.
//
// Verified live via Chrome on 2026-04-14 while logged in as EPYMCAPierce:
//
//   Login:
//     - URL: https://myaccount.mytpu.org/eportal/#/login
//     - #userName (text), #password (password)
//     - Submit <button> containing the text "Login"
//     - On success, URL hash becomes #/overview and the accounts table renders.
//
//   Overview (dashboard):
//     - All service accounts linked to the login render as rows in a
//       <tr class="expand acct"> table.
//     - Each row contains (in order):
//         Col 0: "Hide" / expand toggle
//         Col 1: Account number (as <a href="javascript:void(0)">100220248</a>)
//         Col 2: Service address (.non-mobile)
//         Col 3: Invoice date (MM/DD/YY, e.g. "04/07/26")   ← used for filename
//         Col 4: Due date (MM/DD/YY)
//         Col 5: Amount owed (e.g. "$8389.79")
//         Col 6: Actions — kebob menu ([dropdowntoggle]) + "Pay" button
//
//   Per-account bill flow:
//     1. Find the row whose col 1 text == target account number.
//     2. Click the kebob menu ([dropdowntoggle]) in that row via evaluate().
//     3. The dropdown appears with three <a.dropdown-item> entries:
//          "View alerts", "View bill", "View usage".
//        The "View bill" anchor's href is a pre-signed direct PDF URL:
//          https://myaccount.mytpu.org/rest/document/bill?id=<opaqueToken>
//        This endpoint returns Content-Type: application/pdf (verified 200,
//        ~222 KB, starts with %PDF-).
//     4. Click the "View bill" anchor via evaluate(), capturing its href first.
//        We then fetch the href in-page (credentials: 'include') so session
//        cookies flow through, and write the bytes to disk. In-page fetch is
//        preferred over Puppeteer response buffering because Chrome's built-in
//        PDF viewer otherwise consumes the response body.
//     5. Save the file as CityOfTacoma_<acctNum>_<YYYYMMDD>.pdf.
//
//   Security question: answered with "Olive" if presented (project rule).
// ─────────────────────────────────────────────────────────────────────────────

const UTILITY_COMPANY_ID = 187;
const SCRAPER_ID = 0; // not maintained per project convention

const LOGIN_URL = 'https://myaccount.mytpu.org/eportal/#/login';
const OVERVIEW_URL = 'https://myaccount.mytpu.org/eportal/#/overview';

const SELECTORS = {
    usernameInput: '#userName',
    passwordInput: '#password',
    // Any of these indicate we have landed on a logged-in page.
    loggedInIndicator: [
        'tr.expand.acct',             // accounts overview rows
        'a[href*="/logout"]',         // "LOG OUT" menu anchor
    ].join(', '),
    accountRow: 'tr.expand.acct',
    kebobToggle: '[dropdowntoggle]',
    dropdownViewBill: 'a.dropdown-item',
    // Security question (only present when the portal challenges the login).
    securityQuestionInput: 'input[name*="securityAnswer"], #securityAnswer, input[placeholder*="Security" i], input[placeholder*="Answer" i]',
    badCredentialsSelector: '.alert-danger, .error-message, .text-danger',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    scraperId: SCRAPER_ID,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Unique logins to process: ${uniqueAccounts.length}`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getNewPage();
            await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });

            await page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: browserHelper.__downloadPath,
            });

            await login(page, loginAccount);
            await scrapeAllAccounts(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError(
                { ...baseError, screenshots: browserHelper.screenshotLog },
                err
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ────────────────────────────────────────────────────────────────────
async function login(page, loginAccount) {
    const { online_access_username, online_access_password } = loginAccount;

    debug(`[${online_access_username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.usernameInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 4);

    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.value = '';
    }, SELECTORS.usernameInput);
    await page.type(SELECTORS.usernameInput, online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 15000 });
    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.value = '';
    }, SELECTORS.passwordInput);
    await page.type(SELECTORS.passwordInput, online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    // Click Login button — Angular class names drift, so match by button text.
    debug(`[${online_access_username}] Submitting login form...`);
    await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => /^\s*log\s*in\s*$/i.test((b.innerText || b.textContent || '').trim()));
        if (btn) btn.click();
    });

    // SPA doesn't fire a full navigation event — wait for the overview shell
    // instead, or for a bad credentials / security question to appear.
    await page.waitForFunction(
        (loggedInSel, securityQSel, errSel) => {
            const loggedIn = document.querySelector(loggedInSel);
            const securityQ = document.querySelector(securityQSel);
            const err = document.querySelector(errSel);
            const hashMovedOff = !window.location.hash.includes('/login');
            return !!(loggedIn || securityQ || (err && err.offsetWidth > 0) || hashMovedOff);
        },
        { timeout: 90000 },
        SELECTORS.loggedInIndicator,
        SELECTORS.securityQuestionInput,
        SELECTORS.badCredentialsSelector,
    );

    // Surface credential errors early.
    const errText = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el && el.offsetWidth > 0) return (el.innerText || '').trim();
        return null;
    }, SELECTORS.badCredentialsSelector);
    if (errText) {
        throw new Error(`Login error for ${online_access_username}: ${errText}`);
    }

    // Security question (if presented).
    const hasSecurityQ = await page.$(SELECTORS.securityQuestionInput);
    if (hasSecurityQ) {
        debug(`[${online_access_username}] Security question challenge — answering with "Olive"`);
        await page.type(SELECTORS.securityQuestionInput, 'Olive', { delay: 60 });
        await randomSleepDuration(debug, 1, 2);
        await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button, input[type="submit"]'))
                .find(b => /submit|continue|verify|login/i.test((b.innerText || b.value || '').trim()));
            if (btn) btn.click();
        });
        await page.waitForFunction(
            (loggedInSel) => !!document.querySelector(loggedInSel) || !window.location.hash.includes('/login'),
            { timeout: 60000 },
            SELECTORS.loggedInIndicator,
        );
    }

    // Make sure we are on /overview — the accounts table lives only there.
    if (!page.url().includes('/overview')) {
        debug(`[${online_access_username}] Navigating to overview...`);
        await page.goto(OVERVIEW_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    }
    await page.waitForSelector(SELECTORS.accountRow, { visible: true, timeout: 60000 });
    debug(`[${online_access_username}] Logged in — overview table rendered`);
    await randomSleepDuration(debug, 2, 4);
}

// ─── Iterate each target account for this login ─────────────────────────────
async function scrapeAllAccounts(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Target account numbers: ${JSON.stringify(acct_nums)}`);
    if (!acct_nums || !acct_nums.length) {
        debug(`[${online_access_username}] No target accounts — nothing to scrape`);
        return;
    }

    // Map the accounts visible on the overview page so we can report missing ones.
    const dashboardAccounts = await page.evaluate((rowSel) => {
        const rows = Array.from(document.querySelectorAll(rowSel));
        return rows.map(r => {
            const cells = Array.from(r.children);
            const acctCell = cells[1] || null;
            const acctMatch = acctCell ? (acctCell.innerText || '').match(/\d{6,}/) : null;
            const invoiceDate = (cells[3] && cells[3].innerText || '').trim();
            return {
                acctNum: acctMatch ? acctMatch[0] : null,
                invoiceDate,
            };
        });
    }, SELECTORS.accountRow);
    debug(`[${online_access_username}] Overview rows: ${JSON.stringify(dashboardAccounts)}`);

    for (const target of acct_nums) {
        const cleanAcct = String(target).replace(/\s+/g, '');
        const match = dashboardAccounts.find(r => r.acctNum === cleanAcct);

        if (!match) {
            debug(`[${online_access_username}][${cleanAcct}] Not found on overview — skipping`);
            continue;
        }

        debug(`[${online_access_username}][${cleanAcct}] Processing...`);
        try {
            await scrapeAccount(page, cleanAcct, match.invoiceDate, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${cleanAcct}] Error: ${err.message}`);
            await savePuppeteerError({
                utility_company_scraper_id: SCRAPER_ID,
                online_access_username,
                acct_num: cleanAcct,
                screenshots: browserHelper.screenshotLog,
            }, err);
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Scrape one account's most recent bill ───────────────────────────────────
async function scrapeAccount(page, accountNumber, invoiceDateText, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Convert "MM/DD/YY" → "YYYYMMDD".
    const billDate = normalizeDate(invoiceDateText);
    if (!billDate) {
        throw new Error(`Could not parse invoice date "${invoiceDateText}" for account ${accountNumber}`);
    }
    debug(`[${username}][${accountNumber}] Invoice date: ${billDate}`);

    // Make sure any previously open dropdown is dismissed before we open
    // a new one (only one dropdown is rendered in the DOM at a time).
    await page.evaluate(() => document.body.click());
    await sleep(500);

    // 1. Open the kebob menu on the matching row.
    debug(`[${username}][${accountNumber}] Opening kebob menu...`);
    const kebobOpened = await page.evaluate((rowSel, kebobSel, acct) => {
        const rows = Array.from(document.querySelectorAll(rowSel));
        for (const r of rows) {
            const cells = Array.from(r.children);
            const acctCell = cells[1] || null;
            const rowAcct = acctCell ? ((acctCell.innerText || '').match(/\d{6,}/) || [])[0] : null;
            if (rowAcct === acct) {
                const toggle = r.querySelector(kebobSel);
                if (toggle) {
                    toggle.click();
                    return true;
                }
            }
        }
        return false;
    }, SELECTORS.accountRow, SELECTORS.kebobToggle, accountNumber);

    if (!kebobOpened) {
        throw new Error(`Could not open kebob menu for account ${accountNumber}`);
    }

    // 2. Wait for the "View bill" dropdown-item to materialise.
    await page.waitForFunction((itemSel) => {
        const items = Array.from(document.querySelectorAll(itemSel));
        return items.some(i => i.offsetWidth > 0 && /view\s*bill/i.test(i.innerText || ''));
    }, { timeout: 15000 }, SELECTORS.dropdownViewBill);

    // 3. Read the pre-signed PDF URL from the anchor.
    const pdfUrl = await page.evaluate((itemSel) => {
        const items = Array.from(document.querySelectorAll(itemSel));
        const vb = items.find(i => i.offsetWidth > 0 && /view\s*bill/i.test(i.innerText || ''));
        return vb ? vb.href : null;
    }, SELECTORS.dropdownViewBill);

    if (!pdfUrl) {
        throw new Error(`View bill link not visible for account ${accountNumber}`);
    }
    debug(`[${username}][${accountNumber}] View bill URL: ${pdfUrl.split('?')[0]}?id=<redacted>`);

    // 4. Click the link via evaluate() (per project convention — click over
    //    direct navigation) and then pull the bytes via in-page fetch so that
    //    the session cookies travel naturally and Chrome's PDF viewer does
    //    not swallow the response body.
    await page.evaluate((itemSel) => {
        const items = Array.from(document.querySelectorAll(itemSel));
        const vb = items.find(i => i.offsetWidth > 0 && /view\s*bill/i.test(i.innerText || ''));
        if (vb) vb.click();
    }, SELECTORS.dropdownViewBill);

    // Brief pause so the click registers before we trigger the fetch.
    await sleep(800);

    const base64 = await page.evaluate(async (url) => {
        const resp = await fetch(url, { credentials: 'include' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        const CHUNK = 8192;
        for (let i = 0; i < bytes.length; i += CHUNK) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
        }
        return btoa(bin);
    }, pdfUrl);

    const buffer = Buffer.from(base64, 'base64');
    if (buffer.slice(0, 5).toString('ascii') !== '%PDF-') {
        throw new Error(`Fetched bytes are not a PDF for account ${accountNumber} (got ${buffer.slice(0, 8).toString('utf8')})`);
    }
    if (buffer.length < 1000) {
        throw new Error(`PDF unexpectedly small (${buffer.length} bytes) for account ${accountNumber}`);
    }

    const targetFileName = `${vendor}_${accountNumber}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${accountNumber}] Saved ${targetFileName} (${buffer.length} bytes)`);

    // Close any PDF tab that may have opened from the click, and close the
    // dropdown so the DOM is clean for the next iteration.
    await closeAuxPdfTabs(page);
    await page.evaluate(() => document.body.click()).catch(() => null);
    await sleep(400);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// "MM/DD/YY" or "MM/DD/YYYY" → "YYYYMMDD".
function normalizeDate(str) {
    if (!str) return null;
    const s = String(str).trim();
    const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (slash) {
        const mm = slash[1].padStart(2, '0');
        const dd = slash[2].padStart(2, '0');
        let yyyy = slash[3];
        if (yyyy.length === 2) yyyy = (parseInt(yyyy, 10) >= 70 ? '19' : '20') + yyyy;
        return `${yyyy}${mm}${dd}`;
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}${mm}${dd}`;
    }
    return null;
}

// Close any incognito-context tabs that aren't the dashboard (safety net in
// case clicking "View bill" opens a PDF viewer tab).
async function closeAuxPdfTabs(dashboardPage) {
    try {
        const context = dashboardPage.browserContext();
        const pages = await browserHelper.browser.pages();
        for (const p of pages) {
            if (p === dashboardPage) continue;
            try {
                if (p.browserContext() !== context) continue;
            } catch (_) { /* default context — skip */ }
            try { await p.close(); } catch (_) { /* ignore */ }
        }
    } catch (_) { /* ignore */ }
}

main();
