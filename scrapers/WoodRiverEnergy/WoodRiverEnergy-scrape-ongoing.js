require("dotenv").config();
const debug = require('debug')('ep-scraper:woodriverenergy');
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

// utility_company_id = 1322
const UTILITY_COMPANY_ID = 1322;

// ─── Verified via Chrome inspection on 2026-04-10 ────────────────────────────
//
// Site: Svelte SPA at portal.woodriverenergy.com
// Auth: Cookie-based session — fetch(..., {credentials:'include'}) works
//
// Login flow:
//   URL: https://portal.woodriverenergy.com/login
//   1. Fill input[type="email"] (Email), input[type="password"] (Password)
//   2. Click button.wf-submit-btn ("Sign In")
//      NOTE: page also has Google/Microsoft OAuth buttons (button.sso-btn) — ignore those
//   3. Success: lands on /account/{id}/overview, nav shows a[href="/account"]
//
// Per-account flow (all accounts share one login):
//   1. Navigate to https://portal.woodriverenergy.com/account/{acctNum}/billing
//   2. Wait for .invoice-item-container to load (first invoice row)
//   3. Read invoice date from first .invoice-header-data b (format YYYY-MM-DD)
//   4. Get download URL from first a[href*="invoice-pdf"][href*="download=true"]
//      → Full URL: /account/{acctNum}/billing/invoice-pdf/{invoiceId}?download=true
//   5. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//   6. Save as WoodRiverEnergy_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://portal.woodriverenergy.com/login";
const PORTAL_BASE = "https://portal.woodriverenergy.com";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: 'input[type="email"]',
    passwordSelector: 'input[type="password"]',
    loginButtonSelector: 'button.wf-submit-btn',
    loginSuccessSelector: 'a[href="/account"]',
    badCredentialsSelector: '.error, [class*="error"], [class*="alert"]',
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
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            });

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

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Navigate to the account's billing page ────────────────────────────
    const billingUrl = `${PORTAL_BASE}/account/${acctNum}/billing`;
    debug(`[${username}][${acctNum}] Navigating to ${billingUrl}`);

    await page.goto(billingUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 2. Wait for invoice items to load ────────────────────────────────────
    await page.waitForSelector('.invoice-item-container', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // ── 3. Read invoice date from first row ──────────────────────────────────
    // Date is in a <b> tag inside .invoice-header-data, format: YYYY-MM-DD
    const invoiceDate = await page.evaluate(() => {
        const dateEl = document.querySelector('.invoice-item-container .invoice-header-data b');
        if (!dateEl) return null;
        const text = dateEl.textContent.trim();
        // Expected format: YYYY-MM-DD → convert to YYYYMMDD
        const match = text.match(/(\d{4})-(\d{2})-(\d{2})/);
        return match ? `${match[1]}${match[2]}${match[3]}` : null;
    });

    if (!invoiceDate) {
        debug(`[${username}][${acctNum}] No invoice date found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}`);

    // ── 4. Get the download URL from the first invoice row ───────────────────
    const pdfUrl = await page.evaluate(() => {
        const link = document.querySelector('.invoice-item-container a[href*="invoice-pdf"][href*="download=true"]');
        return link ? link.href : null;
    });

    if (!pdfUrl) {
        debug(`[${username}][${acctNum}] No PDF download link found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] PDF URL: ${pdfUrl}`);

    // ── 5. Fetch PDF using session cookies ───────────────────────────────────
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

    // ── 6. Save file ─────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
