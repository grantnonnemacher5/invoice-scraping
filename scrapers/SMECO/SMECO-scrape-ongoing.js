require("dotenv").config();
const debug = require('debug')('ep-scraper:smeco');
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

// utility_company_id = 1103
const UTILITY_COMPANY_ID = 1103;

// ─── Verified via Chrome inspection on 2026-04-03 ────────────────────────────
//
// Site: Opower DSS portal at dss-smcc.opower.com
// Auth: Cookie-based session
//
// Login flow:
//   URL: https://dss-smcc.opower.com/dss/login
//   1. Login form lives inside shadow DOM of <opower-widget-login>
//   2. Fill shadow:#login-form-email (username), shadow:#login-form-password
//   3. Click shadow:button.login-form-buttons-login ("Log in")
//   4. Success: redirects to /dss/overview, nav shows "Logout" button
//
// Per-account flow (multiple accounts share one login):
//   1. Navigate to https://dss-smcc.opower.com/dss/billing/view
//   2. Account selector is inside shadow DOM of <opower-widget-connected-accounts-selector>
//      a. Click the selector button to open dropdown
//      b. Click the matching <li> by account number text
//      c. Wait for bill summary widget to update
//   3. Bill summary is inside shadow DOM of <opower-widget-bill-summary>
//      a. Read "Posted {Month} {Day}, {Year}" for bill date
//      b. Click "View bill (PDF)" button
//      c. This triggers a fetch to /webcenter/edge/apis/bill-download-v1/cws/smcc/bills/{billId}
//      d. Capture the request URL via page.on('request'), then re-fetch with credentials
//         (response.buffer() returns empty for in-page fetch — the widget consumes the body)
//   4. Save as SMECO_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://dss-smcc.opower.com/dss/login";
const BILLING_VIEW_URL = "https://dss-smcc.opower.com/dss/billing/view";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Month name → number mapping ─────────────────────────────────────────────
const MONTH_MAP = {
    'January': '01', 'February': '02', 'March': '03', 'April': '04',
    'May': '05', 'June': '06', 'July': '07', 'August': '08',
    'September': '09', 'October': '10', 'November': '11', 'December': '12',
};

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            });

            await login(browserHelper.page, loginAccount);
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

// ─── Login ────────────────────────────────────────────────────────────────────
// The login form is inside a shadow DOM on the <opower-widget-login> element.
// Puppeteer cannot directly access shadow DOM inputs with normal selectors,
// so we use page.evaluate() to reach into the shadowRoot.
async function login(page, loginAccount) {
    const { online_access_username, online_access_password } = loginAccount;

    debug(`[${online_access_username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for the login widget shadow DOM to render with inputs
    await page.waitForFunction(() => {
        const widget = document.querySelector('opower-widget-login');
        if (!widget || !widget.shadowRoot) return false;
        return widget.shadowRoot.querySelector('#login-form-email') !== null;
    }, { timeout: 30000 });

    await randomSleepDuration(debug, 1, 2);

    // Fill credentials via shadow DOM
    await page.evaluate((username, password) => {
        const shadow = document.querySelector('opower-widget-login').shadowRoot;
        const emailInput = shadow.querySelector('#login-form-email');
        const passwordInput = shadow.querySelector('#login-form-password');

        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;

        nativeSetter.call(emailInput, username);
        emailInput.dispatchEvent(new Event('input', { bubbles: true }));
        emailInput.dispatchEvent(new Event('change', { bubbles: true }));

        nativeSetter.call(passwordInput, password);
        passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
        passwordInput.dispatchEvent(new Event('change', { bubbles: true }));
    }, online_access_username, online_access_password);

    await randomSleepDuration(debug, 0.5, 1);

    // Click the "Log in" button inside shadow DOM
    await page.evaluate(() => {
        const shadow = document.querySelector('opower-widget-login').shadowRoot;
        shadow.querySelector('button.login-form-buttons-login').click();
    });

    // Wait for redirect away from login page
    await page.waitForFunction(
        () => !window.location.href.includes('/login'),
        { timeout: 30000 }
    );

    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await randomSleepDuration(debug, 2, 3);
    debug(`[${online_access_username}] Login complete — URL: ${page.url()}`);
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // Get the list of account numbers accessible under this login
    const loginAcctNums = loginAccount.acct_nums || acctNums;

    debug(`[${online_access_username}] Navigating to Billing View...`);
    await page.goto(BILLING_VIEW_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for the bill summary widget to load inside shadow DOM
    await page.waitForFunction(() => {
        const widget = document.querySelector('opower-widget-bill-summary');
        if (!widget || !widget.shadowRoot) return false;
        const text = widget.shadowRoot.querySelector('.opattern-scoping-container')?.textContent || '';
        return text.includes('Posted');
    }, { timeout: 30000 });

    await randomSleepDuration(debug, 2, 3);

    for (const acctNum of loginAcctNums) {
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

// ─── Select an account in the account switcher ──────────────────────────────
async function selectAccount(page, acctNum, username) {
    // Check if already on the right account
    const currentAcct = await page.evaluate(() => {
        const selector = document.querySelector('opower-widget-connected-accounts-selector');
        if (!selector || !selector.shadowRoot) return '';
        const btn = selector.shadowRoot.querySelector('button');
        return btn ? btn.textContent.trim() : '';
    });

    if (currentAcct.startsWith(acctNum)) {
        debug(`[${username}][${acctNum}] Already selected`);
        return;
    }

    debug(`[${username}][${acctNum}] Switching account (current: "${currentAcct.split('\n')[0]}")...`);

    // Open the account dropdown
    await page.evaluate(() => {
        const selector = document.querySelector('opower-widget-connected-accounts-selector');
        selector.shadowRoot.querySelector('button').click();
    });

    await randomSleepDuration(debug, 0.5, 1);

    // Wait for dropdown items to appear and click the matching one
    const clicked = await page.evaluate((targetAcctNum) => {
        const selector = document.querySelector('opower-widget-connected-accounts-selector');
        const shadow = selector.shadowRoot;
        const items = shadow.querySelectorAll('li.account-dropdown-selection__item');
        for (const item of items) {
            if (item.textContent.trim().startsWith(targetAcctNum)) {
                item.click();
                return item.textContent.trim().substring(0, 50);
            }
        }
        return null;
    }, acctNum);

    if (!clicked) {
        throw new Error(`Account "${acctNum}" not found in dropdown`);
    }
    debug(`[${username}][${acctNum}] Clicked: "${clicked}"`);

    // Wait for the bill summary to update (it should reflect the new account)
    await page.waitForFunction((expectedAcct) => {
        const selector = document.querySelector('opower-widget-connected-accounts-selector');
        if (!selector || !selector.shadowRoot) return false;
        const btn = selector.shadowRoot.querySelector('button');
        return btn && btn.textContent.trim().startsWith(expectedAcct);
    }, { timeout: 15000 }, acctNum);

    // Wait for bill summary to reload with new data
    await page.waitForFunction(() => {
        const widget = document.querySelector('opower-widget-bill-summary');
        if (!widget || !widget.shadowRoot) return false;
        const text = widget.shadowRoot.querySelector('.opattern-scoping-container')?.textContent || '';
        return text.includes('Posted');
    }, { timeout: 15000 });

    await randomSleepDuration(debug, 1, 2);
}

// ─── Download the most recent bill for one account ───────────────────────────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Switch to the correct account ─────────────────────────────────────
    await selectAccount(page, acctNum, username);

    // ── 2. Read billing date from bill summary ───────────────────────────────
    const billingDate = await page.evaluate(() => {
        const widget = document.querySelector('opower-widget-bill-summary');
        if (!widget || !widget.shadowRoot) return null;
        const text = widget.shadowRoot.querySelector('.opattern-scoping-container')?.textContent || '';
        const match = text.match(/Posted\s+(\w+)\s+(\d+),\s+(\d{4})/);
        if (!match) return null;
        return { month: match[1], day: match[2], year: match[3] };
    });

    if (!billingDate) {
        debug(`[${username}][${acctNum}] No billing date found — skipping`);
        return;
    }

    const mm = MONTH_MAP[billingDate.month];
    if (!mm) {
        debug(`[${username}][${acctNum}] Unknown month "${billingDate.month}" — skipping`);
        return;
    }
    const dd = billingDate.day.padStart(2, '0');
    const dateStr = `${billingDate.year}${mm}${dd}`; // YYYYMMDD
    debug(`[${username}][${acctNum}] Billing date: ${dateStr}`);

    // ── 3. Capture the PDF download URL via request interception ────────────
    // NOTE: response.buffer() returns empty for fetch() requests initiated by
    // the page's own JS — the widget consumes the body before Puppeteer can
    // read it. Instead we capture the request URL, then do our own fetch.
    const urlPromise = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('PDF URL capture timeout')), 30000);
        const handler = (request) => {
            if (request.url().includes('/bill-download-v1/')) {
                clearTimeout(timeout);
                page.off('request', handler);
                resolve(request.url());
            }
        };
        page.on('request', handler);
    });

    // ── 4. Click "View bill (PDF)" button ────────────────────────────────────
    debug(`[${username}][${acctNum}] Clicking View bill (PDF)...`);
    await page.evaluate(() => {
        const widget = document.querySelector('opower-widget-bill-summary');
        const shadow = widget.shadowRoot;
        const buttons = Array.from(shadow.querySelectorAll('button'));
        const pdfBtn = buttons.find(b => b.textContent.includes('View bill (PDF)'));
        if (pdfBtn) pdfBtn.click();
    });

    // ── 5. Wait for the request URL, then fetch PDF ourselves ────────────────
    const pdfUrl = await urlPromise;
    debug(`[${username}][${acctNum}] PDF URL captured: ...${pdfUrl.slice(-60)}`);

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

    const buffer = Buffer.from(base64, 'base64');
    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 6. Save file ─────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${dateStr}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
