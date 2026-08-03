require("dotenv").config();
const debug = require('debug')('ep-scraper:evergy');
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

// Verified via Chrome inspection on 2026-04-13.
//
// Login: https://www.evergy.com/log-in?returnUrl=%2fma%2fmy-account%2faccount-summary
//   - #username, #password, submit #skbutton_form-submit (evaluate-click)
//   - success lands on /ma/my-account/account-summary/single-account
//
// Per account (all share one login; dropdown switches selected account):
//   - Click `.accountSelector__selected` to open dropdown
//   - Click `.accountSelector__option` whose text starts with the acct num
//     (this triggers a page reload under the same URL)
//   - "View Bill Details" anchor: `a.account-summary__due-action` with text
//     /view bill/i. href = /api/document/bill/{id}?acct={n}&date={YYYY-MM-DD}
//     which returns Content-Type: application/pdf using session cookies.
//   - NOTE: that anchor has target="_blank" — clicking it spawns a new tab
//     loading the PDF; those tabs accumulate and hang browserContext.close()
//     between logins, so we fetch directly and do NOT click the anchor.
//   - Save as Evergy_{acctNum}_{YYYYMMDD}.pdf.

const UTILITY_COMPANY_ID = 1359;

const LOGIN_URL = "https://www.evergy.com/log-in?returnUrl=%2fma%2fmy-account%2faccount-summary";
const ACCOUNT_SUMMARY_URL = "https://www.evergy.com/ma/my-account/account-summary/single-account";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    args: ['--start-maximized'],
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#username',
    passwordSelector: '#password',
    loginButtonSelector: '#skbutton_form-submit',
    loginSuccessSelector: '.accountSelector__selected',
    badCredentialsSelector: '.error-message, .login-error, .sk-error',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const selectors = {
    accountDropdownTrigger: '.accountSelector__selected',
    accountOption: '.accountSelector__option',
    accountOptionList: '.accountSelector__option-list',
    viewBillAnchor: 'a.account-summary__due-action',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} total account numbers across ${uniqueAccounts.length} login(s)`);

    const loginAcctNums = {};
    for (const acct of uniqueAccounts) {
        const key = acct.online_access_username + '|' + acct.online_access_password;
        loginAcctNums[key] = [...(loginAcctNums[key] || []), ...(acct.acct_nums || [])];
    }

    for (const loginAccount of uniqueAccounts) {
        const key = loginAccount.online_access_username + '|' + loginAccount.online_access_password;
        const targetAcctNums = [...new Set(loginAcctNums[key] || [])];

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const baseError = {
            utility_company_scraper_id: UTILITY_COMPANY_ID,
            online_access_username: loginDetails.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginDetails.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();
            await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });
            await browserHelper.logIn(loginDetails);
            debug(`[${loginDetails.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginDetails.online_access_username, targetAcctNums);
        } catch (err) {
            debug(`[${loginDetails.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        // Close any stray tabs in this context before tearing it down —
        // otherwise browserContext.close() can hang waiting on in-flight
        // PDF loads/downloads spawned during the session.
        try {
            await closeExtraTabs(browserHelper.page);
        } catch (e) {
            debug(`[${loginDetails.online_access_username}] closeExtraTabs error:`, e.message);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeLogin(page, username, acctNums) {
    if (!page.url().includes('/account-summary')) {
        debug(`[${username}] Navigating to account summary...`);
        await page.goto(ACCOUNT_SUMMARY_URL, { waitUntil: 'networkidle2' });
    }
    await page.waitForSelector(selectors.accountDropdownTrigger, { timeout: 30000 });

    const availableAccounts = await getAccountsFromDropdown(page, username);
    debug(`[${username}] Dropdown shows ${availableAccounts.length} accounts:`, availableAccounts);

    const toScrape = acctNums && acctNums.length
        ? availableAccounts.filter(a => acctNums.map(String).includes(a))
        : availableAccounts;

    debug(`[${username}] Will scrape ${toScrape.length} account(s):`, toScrape);

    for (const acctNum of toScrape) {
        try {
            await downloadForAccount(page, String(acctNum), username);
        } catch (err) {
            debug(`[${username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
        }
        try { await closeExtraTabs(page); } catch (e) { /* no-op */ }
        await randomSleepDuration(debug, 2, 4);
    }
}

async function getAccountsFromDropdown(page, username) {
    debug(`[${username}] Opening account dropdown to enumerate accounts...`);

    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.click();
    }, selectors.accountDropdownTrigger);
    await randomSleepDuration(debug, 1, 2);

    const accounts = await page.evaluate((optionSel) => {
        const opts = Array.from(document.querySelectorAll(optionSel));
        return opts
            .map(o => (o.textContent || '').trim())
            .map(t => (t.match(/^\s*(\d{6,})/) || [])[1])
            .filter(Boolean);
    }, selectors.accountOption);

    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.click();
    }, selectors.accountDropdownTrigger);
    await randomSleepDuration(debug, 1, 2);

    return accounts;
}

async function selectAccount(page, acctNum, username) {
    const currentSelected = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? el.textContent.trim() : '';
    }, selectors.accountDropdownTrigger);

    if (currentSelected.startsWith(acctNum)) {
        debug(`[${username}][${acctNum}] Already selected`);
        return;
    }

    debug(`[${username}][${acctNum}] Opening dropdown to select account...`);
    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.click();
    }, selectors.accountDropdownTrigger);
    await randomSleepDuration(debug, 1, 2);

    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null);

    const clicked = await page.evaluate((optionSel, target) => {
        const opts = Array.from(document.querySelectorAll(optionSel));
        const match = opts.find(o => (o.textContent || '').trim().startsWith(target));
        if (match) { match.click(); return true; }
        return false;
    }, selectors.accountOption, acctNum);

    if (!clicked) throw new Error(`Account option not found for ${acctNum}`);
    await navPromise;

    await page.waitForSelector(selectors.accountDropdownTrigger, { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);
}

async function downloadForAccount(page, acctNum, username) {
    debug(`[${username}][${acctNum}] Processing account...`);

    await selectAccount(page, acctNum, username);

    const billInfo = await page.evaluate((anchorSel) => {
        const anchors = Array.from(document.querySelectorAll(anchorSel));
        const vbd = anchors.find(a => /view bill/i.test(a.textContent || ''));
        if (!vbd) return null;
        return { href: vbd.href, text: vbd.textContent.trim() };
    }, selectors.viewBillAnchor);

    if (!billInfo || !billInfo.href) {
        debug(`[${username}][${acctNum}] No "View Bill Details" link found — skipping`);
        return;
    }

    let billingDate = null;
    try {
        const u = new URL(billInfo.href);
        const date = u.searchParams.get('date');
        if (date) billingDate = date.replace(/-/g, '');
    } catch (e) {
        debug(`[${username}][${acctNum}] Failed to parse bill URL: ${billInfo.href}`);
    }

    if (!billingDate) {
        const d = new Date();
        billingDate = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
        debug(`[${username}][${acctNum}] Using fallback billing date: ${billingDate}`);
    }

    debug(`[${username}][${acctNum}] Bill URL: ${billInfo.href}  date=${billingDate}`);

    let buffer;
    let contentType;
    try {
        const result = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return { base64: btoa(binary), contentType: res.headers.get('content-type') || '' };
        }, billInfo.href);
        buffer = Buffer.from(result.base64, 'base64');
        contentType = result.contentType;
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // Validate that we actually received a PDF and not an HTML error page
    if (!contentType.includes('application/pdf')) {
        debug(`[${username}][${acctNum}] Unexpected Content-Type "${contentType}" — expected application/pdf, skipping`);
        return;
    }

    if (!buffer.slice(0, 5).equals(Buffer.from('%PDF-'))) {
        debug(`[${username}][${acctNum}] Response does not start with PDF magic bytes — skipping`);
        return;
    }

    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

// Close every tab in the current browser context except the main page.
// Prevents stray tabs (PDF previews, SSO popups) from holding the incognito
// context open when browserContext().close() is called between logins, which
// otherwise manifests as a hang at the next getPage().
async function closeExtraTabs(mainPage) {
    if (!mainPage) return;
    const context = mainPage.browserContext();
    const pages = await context.pages();
    await Promise.all(pages.map(async (p) => {
        if (p === mainPage) return;
        try {
            await p.close({ runBeforeUnload: false });
        } catch (e) {
            debug(`closeExtraTabs: failed to close tab ${p.url()}: ${e.message}`);
        }
    }));
}

main();
