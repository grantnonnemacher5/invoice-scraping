require("dotenv").config();
const debug = require('debug')('ep-scraper:cornbelt');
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

// utility_company_id = 1848
const UTILITY_COMPANY_ID = 1848;

// ─── Verified via Chrome inspection on 2026-03-20 ────────────────────────────
//
// Site: Angular + Angular Material SPA at cornbeltenergy.smarthub.coop
// Auth: Cookie-based — fetch(..., {credentials:'include'}) works
//
// Login flow:
//   URL: https://cornbeltenergy.smarthub.coop/ui/#/login
//   1. Fill input[type="text"] (Email), input[type="password"]
//   2. Click button.mat-button:not(.mat-icon-button) ("Sign In")
//      NOTE: two buttons on page — visibility toggle (.mat-icon-button) must be excluded
//   3. Success: lands on #/home, nav shows a[href*="billingHistory"]
//
// Per-account flow (all accounts share one login):
//   1. Navigate to https://cornbeltenergy.smarthub.coop/ui/#/billingHistory
//   2. Wait for mat-row.mat-row (first account pre-selected)
//   3. For each account number:
//      a. Click .account-select-container to open dropdown
//      b. Type account number into input[type="text"].mat-input-element via native events
//         (Angular Material requires native setter + dispatchEvent('input'))
//      c. Click matching span (text starts with account number)
//      d. Wait for span.current-selection text to start with account number
//      e. Wait for mat-row.mat-row to reload
//      f. Read billing date from mat-cell.cdk-column-Billing-Date (format MM/DD/YYYY)
//      g. Intercept window.open, click a.view-bill-pdf
//         → Angular calls window.open(signedPdfUrl, '_blank')
//         → URL: /services/secured/billPdfService/YYYY_MM_DD_{acctNbr}.pdf?account=...&uuid=...
//      h. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//      i. Save as CornBeltEnergy_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://cornbeltenergy.smarthub.coop/ui/#/login";
const BILLING_HISTORY_URL = "https://cornbeltenergy.smarthub.coop/ui/#/billingHistory";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    // Angular Material inputs: no stable id/name, use type selectors
    usernameSelector: 'input[type="text"]',
    passwordSelector: 'input[type="password"]',
    // Two buttons on page: mat-icon-button (visibility toggle) and mat-button (Sign In)
    loginButtonSelector: 'button.mat-button:not(.mat-icon-button)',
    // Nav link only rendered once authenticated
    loginSuccessSelector: '[data-mat-icon-name="nav-sign-out"]',
    badCredentialsSelector: 'mat-error, .cml-error',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {

            await browserHelper.getPage()
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            })

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    debug(`[${online_access_username}] Navigating to Billing History...`);
    await page.goto(BILLING_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for billing table to load
    await page.waitForSelector('mat-row.mat-row', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    for (const acctNum of acctNums) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, String(acctNum), online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Select an account in the billing history switcher ────────────────────────
// Clicks the red account bar, types the account number into the filter,
// clicks the matching span, then waits for the table to refresh.
async function selectAccount(page, acctNum, username) {
    // Skip if already selected
    const currentSelection = await page.$eval(
        'span.current-selection',
        el => el.textContent.trim()
    ).catch(() => '');

    if (currentSelection.startsWith(acctNum)) {
        debug(`[${username}][${acctNum}] Already selected ("${currentSelection}")`);
        return;
    }

    debug(`[${username}][${acctNum}] Opening account switcher (current: "${currentSelection}")...`);
    await page.click('.account-select-container');

    // Wait for the filter input to appear
    await page.waitForSelector('input[type="text"].mat-input-element', { visible: true, timeout: 10000 });
    await randomSleepDuration(debug, 0.5, 1);

    // Type account number via native events — Angular Material requires this to
    // trigger its internal filter binding (same pattern as AngularJS scrapers).
    await page.evaluate((searchText) => {
        const input = document.querySelector('input[type="text"].mat-input-element');
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, searchText);
        input.dispatchEvent(new Event('input',  { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, acctNum);

    await randomSleepDuration(debug, 1, 2);

    // Click the matching account span in the filtered list
    const clicked = await page.evaluate((targetAcctNum) => {
        const spans = Array.from(document.querySelectorAll('span'));
        const target = spans.find(s => s.textContent.trim().startsWith(targetAcctNum));
        if (target) { target.click(); return target.textContent.trim(); }
        return null;
    }, acctNum);

    if (!clicked) {
        throw new Error(`[${username}][${acctNum}] Account "${acctNum}" not found in switcher dropdown`);
    }
    debug(`[${username}][${acctNum}] Clicked: "${clicked}"`);

    // Wait for the account header to reflect the new selection
    await page.waitForFunction(
        (expectedAcctNum) => {
            const sel = document.querySelector('span.current-selection');
            return sel && sel.textContent.trim().startsWith(expectedAcctNum);
        },
        { timeout: 15000 },
        acctNum
    );

    // Wait for billing table to refresh
    await page.waitForSelector('mat-row.mat-row', { timeout: 15000 });
    await randomSleepDuration(debug, 1, 2);
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Switch to the correct account ─────────────────────────────────────
    await selectAccount(page, acctNum, username);

    // ── 2. Read billing date from first row ───────────────────────────────────
    // The date cell has class cdk-column-Billing-Date and contains "MM/DD/YYYY"
    const billingDate = await page.evaluate(() => {
        const cell = document.querySelector('mat-cell.cdk-column-Billing-Date');
        if (!cell) return null;
        const match = cell.textContent.trim().match(/(\d{2})\/(\d{2})\/(\d{4})/);
        return match ? `${match[3]}${match[1]}${match[2]}` : null; // → YYYYMMDD
    });

    if (!billingDate) {
        debug(`[${username}][${acctNum}] No billing date found in first row — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Billing date: ${billingDate}`);

    // ── 3. Intercept window.open to capture the signed PDF URL ────────────────
    // Angular constructs a signed URL (with timestamp + uuid) and calls
    // window.open(url, '_blank'). We capture it without opening a new tab.
    await page.evaluate(() => {
        window.__capturedPdfUrl = null;
        window.open = function(url) {
            window.__capturedPdfUrl = url;
            return null; // suppress new tab — we'll fetch directly
        };
    });

    // ── 4. Click "View Bill" on the first row ─────────────────────────────────
    debug(`[${username}][${acctNum}] Clicking View Bill...`);
    await page.click('a.view-bill-pdf');
    await randomSleepDuration(debug, 2, 3);

    const pdfUrl = await page.evaluate(() => window.__capturedPdfUrl);
    if (!pdfUrl) {
        debug(`[${username}][${acctNum}] window.open was not triggered after View Bill click — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] PDF URL: ...${pdfUrl.slice(-60)}`);

    // ── 5. Fetch PDF using session cookies ────────────────────────────────────
    let buffer;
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
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 6. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
