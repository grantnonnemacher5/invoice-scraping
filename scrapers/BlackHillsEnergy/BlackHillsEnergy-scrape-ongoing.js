require("dotenv").config();
const debug = require('debug')('ep-scraper:blackhillsenergy');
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
const { DateTime } = require("luxon");
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 222 (from CSV)
const UTILITY_COMPANY_ID = 222;
const SCRAPER_ID = 0; // not well-maintained per project conventions

// ─── Verified via Chrome inspection on 2026-03-21 ────────────────────────────
//
// Site: Angular SPA at blackhillsenergy.com/my-account/
//
// Login flow (has reCAPTCHA v2 checkbox):
//   URL: https://www.blackhillsenergy.com/my-account/login
//   1. Fill input[name="username"], input[type="password"]
//   2. Call page.solveRecaptchas() (2captcha via puppeteer-extra-plugin-recaptcha)
//   3. Click button[type="submit"]
//   4. Redirected to /my-account/account-selector → wait for div.click-list
//
// Per-account flow:
//   1. Navigate to ACCOUNT_SELECTOR_URL each iteration
//   2. Wait for div.click-list; find div.list-item-header whose text equals
//      the cleaned account number (spaces stripped); walk up to div.click-list
//      ancestor and click it → navigates to /my-account/dashboard
//   3. On dashboard: arm billing/history/max response interceptor (fires on
//      the detail page load), then click button "BILL DETAILS"
//   4. On /billing/overview/detail: parse createDate from intercepted
//      billing/history/max JSON → YYYYMMDD bill date string;
//      arm billing/document interceptor, click button "VIEW PAPER BILL"
//   5. On /billing/overview/view-bill: intercepted billing/document response
//      IS the raw PDF binary → save as BlackHillsEnergy_{acctNum}_{date}.pdf
//
// Key API endpoints observed:
//   GET /cpm/v1/account/{acctNum}/billing/history/max
//       → JSON array; [0].createDate = "YYYY-MM-DD", [0].billId = billHeaderId
//   GET /cpm/v1/account/{acctNum}/billing/document/billheaderid/{billId}
//       → raw PDF binary (application/pdf)

const LOGIN_URL = "https://www.blackhillsenergy.com/my-account/login";
const ACCOUNT_SELECTOR_URL = "https://www.blackhillsenergy.com/my-account/account-selector";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresRecaptchaSolver: true, // reCAPTCHA v2 on login page — solved via 2captcha
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();
            await loginWithRecaptcha(page, loginAccount.online_access_username, loginAccount.online_access_password);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeLogin(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login with reCAPTCHA solve ───────────────────────────────────────────────
// The standard browserHelper.logIn() does not call page.solveRecaptchas(), so
// we handle BHE login manually. The reCAPTCHA plugin is already attached to the
// puppeteer instance via __requiresRecaptchaSolver: true.
async function loginWithRecaptcha(page, username, password) {
    debug(`[${username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    await page.waitForSelector('input[name="username"]', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 3, 5);

    // Fill in credentials
    await page.evaluate(() => { document.querySelector('input[name="username"]').value = ''; });
    await page.type('input[name="username"]', username, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);
    await page.type('input[type="password"]', password, { delay: 150 });
    await randomSleepDuration(debug, 2, 3);

    // Solve reCAPTCHA via 2captcha before submitting
    debug(`[${username}] Solving reCAPTCHA...`);
    const { solved, error } = await page.solveRecaptchas();
    if (error) debug(`[${username}] reCAPTCHA solve warning: ${error}`);
    debug(`[${username}] reCAPTCHA solved: ${solved.length} solution(s)`);
    await randomSleepDuration(debug, 1, 2);

    // Submit the form and wait for navigation to account-selector
    debug(`[${username}] Submitting login form...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }),
        page.evaluate(() => document.querySelector('button[type="submit"]').click()),
    ]);

    // Wait for account list to confirm successful login
    await page.waitForSelector('div.click-list', { visible: true, timeout: 30000 });
    debug(`[${username}] Login confirmed`);
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount) {
    const { online_access_username } = loginAccount;

    const accounts = await db("utility_accounts")
        .where("utility_company_id", UTILITY_COMPANY_ID)
        .where("online_access_username", online_access_username)
        .where("status", "Active")
        .select("id", "acct_num", "latest_invoice_date");

    debug(`[${online_access_username}] ${accounts.length} account(s) to process`);

    for (const acct of accounts) {
        debug(`[${online_access_username}][${acct.acct_num}] Processing...`);
        try {
            await downloadForAccount(page, acct, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acct.acct_num}] Error: ${err.message}`);
            await savePuppeteerError(
                { utility_company_scraper_id: SCRAPER_ID, online_access_username, acct_num: acct.acct_num },
                err
            );
        }
        await randomSleepDuration(debug, 3, 5);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acct, username) {
    // Account numbers in DB have spaces (e.g. "0041 8049 48"); the site
    // renders them without spaces ("0041804948").
    const cleanAcctNum = acct.acct_num.replace(/\s+/g, '');

    // ── 1. Navigate to account selector ───────────────────────────────────────
    debug(`[${username}][${acct.acct_num}] Navigating to account selector...`);
    await page.goto(ACCOUNT_SELECTOR_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('div.click-list', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 2. Click the account row matching cleanAcctNum ─────────────────────────
    debug(`[${username}][${acct.acct_num}] Clicking account row for "${cleanAcctNum}"...`);
    const clicked = await page.evaluate((targetAcctNum) => {
        // Account numbers are in div.list-item-header inside div.click-list rows
        const headers = Array.from(document.querySelectorAll('div.list-item-header'));
        const header = headers.find(h => h.textContent.trim() === targetAcctNum);
        if (!header) return false;

        // Walk up to the clickable row container (div.click-list)
        let el = header.parentElement;
        while (el) {
            if (el.classList.contains('click-list')) {
                el.click();
                return true;
            }
            el = el.parentElement;
        }
        return false;
    }, cleanAcctNum);

    if (!clicked) {
        throw new Error(`Account "${cleanAcctNum}" not found on account-selector page`);
    }

    // ── 3. Wait for dashboard to load ──────────────────────────────────────────
    debug(`[${username}][${acct.acct_num}] Waiting for dashboard...`);
    await page.waitForFunction(
        () => window.location.pathname === '/my-account/dashboard',
        { timeout: 30000 }
    );
    await randomSleepDuration(debug, 2, 3);

    // Arm billing/history/max interceptor BEFORE clicking BILL DETAILS.
    // This endpoint fires when the billing/overview/detail page loads.
    const billingHistoryPromise = page.waitForResponse(
        res => res.url().includes('/billing/history/max') && res.status() === 200,
        { timeout: 45000 }
    ).catch(() => null);

    // ── 4. Click BILL DETAILS ──────────────────────────────────────────────────
    debug(`[${username}][${acct.acct_num}] Waiting for BILL DETAILS button...`);
    await page.waitForFunction(() => {
        const btns = Array.from(document.querySelectorAll('button, a'));
        return btns.some(b => b.textContent.trim() === 'BILL DETAILS');
    }, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}][${acct.acct_num}] Clicking BILL DETAILS...`);
    const clickedBillDetails = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a'));
        const btn = btns.find(b => b.textContent.trim() === 'BILL DETAILS');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!clickedBillDetails) throw new Error('Could not find BILL DETAILS button');

    // ── 5. Wait for bill detail page and extract bill date ─────────────────────
    debug(`[${username}][${acct.acct_num}] Waiting for bill detail page...`);
    await page.waitForFunction(
        () => window.location.pathname === '/my-account/billing/overview/detail',
        { timeout: 30000 }
    );

    // Parse bill date from the intercepted billing/history/max JSON
    const historyResponse = await billingHistoryPromise;
    let billDate = 'unknown';
    if (historyResponse) {
        try {
            const historyData = await historyResponse.json();
            if (Array.isArray(historyData) && historyData.length > 0 && historyData[0].createDate) {
                billDate = DateTime.fromISO(historyData[0].createDate).toFormat('yyyyMMdd');
                debug(`[${username}][${acct.acct_num}] Bill date from history API: ${billDate} (billId: ${historyData[0].billId})`);
            }
        } catch (e) {
            debug(`[${username}][${acct.acct_num}] Could not parse billing history response: ${e.message}`);
        }
    } else {
        debug(`[${username}][${acct.acct_num}] billing/history/max response not intercepted — bill date will be "unknown"`);
    }

    // Wait for VIEW PAPER BILL button to appear on this page
    await page.waitForFunction(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        return btns.some(b => b.textContent.trim() === 'VIEW PAPER BILL');
    }, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Arm the PDF document interceptor BEFORE clicking VIEW PAPER BILL
    const pdfDocumentPromise = page.waitForResponse(
        res => res.url().includes('/billing/document/billheaderid/') && res.status() === 200,
        { timeout: 60000 }
    ).catch(() => null);

    // ── 6. Click VIEW PAPER BILL ───────────────────────────────────────────────
    debug(`[${username}][${acct.acct_num}] Clicking VIEW PAPER BILL...`);
    const clickedViewBill = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => b.textContent.trim() === 'VIEW PAPER BILL');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!clickedViewBill) throw new Error('Could not find VIEW PAPER BILL button');

    // ── 7. Wait for view-bill page and intercept PDF ───────────────────────────
    debug(`[${username}][${acct.acct_num}] Waiting for view-bill page...`);
    await page.waitForFunction(
        () => window.location.pathname === '/my-account/billing/overview/view-bill',
        { timeout: 30000 }
    );

    const pdfResponse = await pdfDocumentPromise;
    if (!pdfResponse) {
        throw new Error('PDF response from /billing/document/billheaderid/ was not intercepted');
    }

    const pdfBuffer = await pdfResponse.buffer();
    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(`PDF buffer too small (${pdfBuffer?.length ?? 0} bytes) — skipping`);
    }

    // ── 8. Save the PDF ────────────────────────────────────────────────────────
    const cleanAcctNumFile = acct.acct_num.replace(/[\/\\:\s]/g, '-');
    const targetFileName = `${vendor}_${cleanAcctNumFile}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${username}][${acct.acct_num}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
}

main();
