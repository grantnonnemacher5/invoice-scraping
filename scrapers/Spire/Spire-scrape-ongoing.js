require("dotenv").config();
const debug = require('debug')('ep-scraper:spire');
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

// utility_company_id = 1166
const UTILITY_COMPANY_ID = 1166;

// ─── Verified via Chrome inspection on 2026-03-23 ────────────────────────────
//
// Site: Liferay portal SPA at myaccount.spireenergy.com
//
// Login flow:
//   URL: https://myaccount.spireenergy.com/web/customer/registration/#/sign-in
//   1. Fill #loginEmail, #loginPassword
//   2. Click button.btn.btn-primary (first match = "Sign in")
//   3. Success: Liferay adds class "signed-in" to <body> immediately — use that
//      as loginSuccessSelector rather than .account-number (which is inside
//      <ngapps-account-tile class="hide-tile"> and appears invisible to Puppeteer)
//
// Per-account flow (one login may own multiple accounts):
//   1. Navigate to /group/customer/accounts
//   2. Find .account-number p matching the target account number
//   3. Click "View Details" link inside that card's .tile-body via evaluate()
//   4. Wait for URL to include /overview
//   5. Click "Billing and payment history" nav link via evaluate()
//   6. Wait for URL to include billing-and-payment-history
//   7. Wait for first "View bill" link to appear in the table
//   8. Intercept window.open, click first "View bill" link
//      → window.open fires TWICE; only the second call carries the real URL:
//        /o/rest/billing/api/v1/bill-payment-history/{acctNum}/invoice
//          ?date=YYYY-MM-DD&invoiceIdOrHash={12-digit-number}
//   9. Fetch PDF via fetch(url, {credentials:'include'})
//  10. Save as Spire_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://myaccount.spireenergy.com/web/customer/registration/#/sign-in";
const ACCOUNTS_URL = "https://myaccount.spireenergy.com/group/customer/accounts";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#loginEmail',
    passwordSelector: '#loginPassword',
    // Three submit buttons on page — first match is "Sign in"
    loginButtonSelector: 'button.btn.btn-primary',
    // Liferay adds "signed-in" to <body> immediately on any authenticated page,
    // before Angular bootstraps — far more reliable than waiting for Angular tiles
    loginSuccessSelector: 'body.signed-in',
    badCredentialsSelector: '.alert-danger, [class*="error-message"]',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`${uniqueAccounts.length} unique login(s) to process`);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount);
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
async function scrapeLogin(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Processing ${acct_nums.length} account(s): ${acct_nums.join(', ')}`);

    for (const acctNum of acct_nums) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, String(acctNum), online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {

    // ── 1. Navigate to accounts list ─────────────────────────────────────────
    debug(`[${username}][${acctNum}] Navigating to accounts page...`);
    await page.goto(ACCOUNTS_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('.account-number', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // ── 2. Find account card and click "View Details" ─────────────────────────
    debug(`[${username}][${acctNum}] Clicking View Details...`);
    const found = await page.evaluate((targetAcct) => {
        const acctPs = Array.from(document.querySelectorAll('.account-number p'));
        const acctP = acctPs.find(p => p.textContent.trim() === targetAcct);
        if (!acctP) return false;
        const tileBody = acctP.closest('.tile-body');
        if (!tileBody) return false;
        const viewLink = Array.from(tileBody.querySelectorAll('a'))
            .find(a => a.textContent.trim() === 'View Details');
        if (!viewLink) return false;
        viewLink.click();
        return true;
    }, acctNum);

    if (!found) {
        throw new Error(`Account "${acctNum}" not found in accounts grid`);
    }

    // ── 3. Wait for Overview page to load ────────────────────────────────────
    await page.waitForFunction(
        () => window.location.href.includes('/overview'),
        { timeout: 30000 }
    );
    // Wait for nav links to be ready
    await page.waitForFunction(
        () => Array.from(document.querySelectorAll('a'))
            .some(a => a.textContent.trim().toLowerCase().includes('billing and payment')),
        { timeout: 30000 }
    );
    await randomSleepDuration(debug, 1, 2);

    // ── 4. Click "Billing and payment history" nav link ───────────────────────
    debug(`[${username}][${acctNum}] Clicking Billing and payment history...`);
    const billingFound = await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(a => a.textContent.trim().toLowerCase().includes('billing and payment'));
        if (!link) return false;
        link.click();
        return true;
    });

    if (!billingFound) {
        throw new Error('Billing and payment history link not found on overview page');
    }

    // ── 5. Wait for billing history page and "View bill" rows to render ───────
    await page.waitForFunction(
        () => window.location.href.includes('billing-and-payment-history'),
        { timeout: 30000 }
    );
    await page.waitForFunction(
        () => Array.from(document.querySelectorAll('a'))
            .some(a => a.textContent.trim().toLowerCase() === 'view bill'),
        { timeout: 30000 }
    );
    await randomSleepDuration(debug, 1, 2);

    // ── 6. Intercept window.open, click first "View bill" ─────────────────────
    // The app fires window.open twice per click:
    //   Call 1: non-string argument (ignored)
    //   Call 2: the real signed invoice URL with ?date=&invoiceIdOrHash=
    await page.evaluate(() => {
        window.__capturedPdfUrl = null;
        window.open = function(url) {
            const urlStr = typeof url === 'string' ? url : '';
            if (urlStr.includes('/invoice')) {
                window.__capturedPdfUrl = urlStr;
            }
            return null; // suppress new tab
        };
    });

    debug(`[${username}][${acctNum}] Clicking View bill...`);
    await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(a => a.textContent.trim().toLowerCase() === 'view bill');
        if (link) link.click();
    });

    await randomSleepDuration(debug, 2, 3);

    const pdfUrl = await page.evaluate(() => window.__capturedPdfUrl);
    if (!pdfUrl) {
        debug(`[${username}][${acctNum}] window.open did not fire with an invoice URL — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Captured invoice path: ${new URL(pdfUrl, 'https://myaccount.spireenergy.com').pathname}`);

    // ── 7. Parse date from URL for filename ───────────────────────────────────
    const urlObj = new URL(pdfUrl, 'https://myaccount.spireenergy.com');
    const dateParam = urlObj.searchParams.get('date'); // "YYYY-MM-DD"
    if (!dateParam) {
        debug(`[${username}][${acctNum}] No date param in PDF URL — skipping`);
        return;
    }
    const billingDate = dateParam.replace(/-/g, ''); // → "YYYYMMDD"
    debug(`[${username}][${acctNum}] Billing date: ${billingDate}`);

    // ── 8. Fetch PDF bytes using session cookies ───────────────────────────────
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
        debug(`[${username}][${acctNum}] PDF fetch failed: ${e.message}`);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 9. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
