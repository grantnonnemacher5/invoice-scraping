require("dotenv").config();
const debug = require('debug')('ep-scraper:dothanutilities');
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

// utility_company_id = 1390
const UTILITY_COMPANY_ID = 1390;

// ─── Verified via Chrome inspection on 2026-03-22 ────────────────────────────
//
// Site: ColdFusion / jQuery app at www.myusage.com (Exceleron MyUsage)
//
// Login flow:
//   URL: https://www.myusage.com/
//   1. Fill #login_email, #login_password
//   2. Click button.btn.login-form__submit
//   3. Success: redirects to data.cfm?appPage=Postpaid&..., nav shows a.logout-btn
//
// Per-account flow:
//   1. Post-login lands on Account Summary for the default account
//   2. Sidebar = #content > div > div:nth-child(2)
//      — 32 child <div>s, each with onclick + cursor:pointer
//      — text starts directly with account number (e.g. "359-28573...")
//      — clicking triggers a FULL PAGE NAVIGATION (new appFlow param)
//   3. After navigation, wait for #gridBillHistory to load
//   4. First bill row: #gridBillHistory tbody tr:first-child
//      — td:first-child contains <a target="_newwin..."> wrapping date text + pdf.png
//      — date text format: MM/DD/YYYY
//      — clicking the <a> opens the PDF in a NEW BROWSER TAB (href + target, not window.open)
//   5. Capture the new tab URL via browser.once('targetcreated', ...)
//   6. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//   7. Save as DothanUtilities_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://www.myusage.com/";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#login_email',
    passwordSelector: '#login_password',
    loginButtonSelector: 'button.btn.login-form__submit',
    // Logout button appears in header once authenticated
    loginSuccessSelector: 'a.logout-btn',
    badCredentialsSelector: '.alert-danger',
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
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            // Wait for Account Summary to fully render
            await browserHelper.page.waitForSelector('#gridBillHistory', { timeout: 30000 });
            await randomSleepDuration(debug, 2, 3);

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

// ─── Click the sidebar account div and wait for full-page navigation ──────────
async function selectAccount(page, acctNum, username) {
    debug(`[${username}][${acctNum}] Clicking sidebar account...`);

    const found = await page.evaluate((targetAcct) => {
        const sidebarContainer = document.querySelector('#content > div > div:nth-child(2)');
        if (!sidebarContainer) return false;
        const match = Array.from(sidebarContainer.children).find(d =>
            d.textContent.trim().startsWith(targetAcct)
        );
        if (match) { match.click(); return true; }
        return false;
    }, acctNum);

    if (!found) {
        throw new Error(`[${username}][${acctNum}] Sidebar account div not found`);
    }

    // Clicking triggers a full page navigation — wait for it to complete
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('#gridBillHistory', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}][${acctNum}] Account page loaded`);
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Switch to the account via the sidebar ──────────────────────────────
    await selectAccount(page, acctNum, username);

    // ── 2. Read bill date from first row of #gridBillHistory ──────────────────
    // First cell of first row contains <a> whose visible text is "MM/DD/YYYY"
    const billingDate = await page.evaluate(() => {
        const link = document.querySelector(
            '#gridBillHistory tbody tr:first-child td:first-child a'
        );
        if (!link) return null;
        const text = link.textContent.trim();
        const m = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (!m) return null;
        return `${m[3]}${m[1].padStart(2,'0')}${m[2].padStart(2,'0')}`; // YYYYMMDD
    });

    if (!billingDate) {
        debug(`[${username}][${acctNum}] No billing date in #gridBillHistory — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Billing date: ${billingDate}`);

    // ── 3. Capture the new tab that opens when clicking the bill date link ────
    // The <a> has target="_newwin..." so the browser opens a new tab with the PDF
    const newPagePromise = new Promise((resolve) => {
        page.browser().once('targetcreated', async (target) => {
            try {
                const newPage = await target.page();
                if (newPage) resolve(newPage);
            } catch (e) {
                resolve(null);
            }
        });
    });

    debug(`[${username}][${acctNum}] Clicking bill date link...`);
    await page.evaluate(() => {
        const link = document.querySelector(
            '#gridBillHistory tbody tr:first-child td:first-child a'
        );
        if (link) link.click();
    });

    const newPage = await Promise.race([
        newPagePromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout waiting for new tab')), 15000))
    ]);

    if (!newPage) {
        debug(`[${username}][${acctNum}] No new tab opened — skipping`);
        return;
    }

    // Wait for the new tab to finish loading to get its final URL
    try {
        await newPage.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 });
    } catch (_) { /* may already be loaded */ }

    const pdfUrl = newPage.url();
    debug(`[${username}][${acctNum}] PDF URL: ...${pdfUrl.slice(-80)}`);
    await newPage.close();

    if (!pdfUrl || pdfUrl === 'about:blank') {
        debug(`[${username}][${acctNum}] PDF URL blank — skipping`);
        return;
    }

    // ── 4. Fetch PDF using session cookies from the main page ─────────────────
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

    // ── 5. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
