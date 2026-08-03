require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofbloomington');
const path = require('path');
const fs = require('fs');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { formatDateToYYYYMMDD } = require("../../helpers/dateHelpers");
const {
    sleep,
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Configuration ───────────────────────────────────────────────────────────

const UTILITY_COMPANY_ID = 118;
const SCRAPER_ID = 8;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Verified via Chrome inspection on 2026-04-22 (EnergyPrint login):
//   GET /api/Customer/AccountsApi/Get
//     → 200, JSON `{ customer, accounts: [{ locationId, accountNumber, ... }] }`
//   GET /api/customer/billsApi/<locationId>
//     → 200, JSON `[{ statementNumber, statementDate, amount }, ...]`
//       (sorted newest-first; matches the site's own `gotoFirstStatementNumber`
//        which uses `bills[0]`)
//   GET /Customer/Bills/Detail/<statementNumber>
//     → 200, Content-Type: application/pdf, body is the raw PDF
//
// The site's "Current Bill" button calls `gotoFirstStatementNumber(path, acct)`
// which does `window.open(path + "/" + acct.bills[0].statementNumber, "_blank")`.
// In headful Chrome that popup renders the PDF inline rather than triggering a
// download, so we fetch it directly in the authenticated session instead.
const ACCOUNTS_API = '/api/Customer/AccountsApi/Get';
const BILLS_API_PREFIX = '/api/customer/billsApi/';
const BILL_PDF_PREFIX = '/Customer/Bills/Detail/';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    scraperId: SCRAPER_ID,
};

let loginDetails = {
    loginUrl: 'https://customerweb.bloomingtonmn.gov/',
    usernameSelector: '#userName',
    passwordSelector: '#password',
    loginButtonSelector: '.btn.btn-primary.pull-right',
    loginSuccessSelector: '.panel-group',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    logoutSelector: 'a[href="/Customer/App/LogOut"]',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Found ${uniqueAccounts.length} unique logins to process`);
    debug(`Target account numbers: ${JSON.stringify(acctNums)}`);

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginDetails.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeAllAccounts(browserHelper.page, account, acctNums);
            await logout(browserHelper.page);
        } catch (err) {
            debug(`Error scraping account (${loginDetails.online_access_username}):`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Scraping logic ──────────────────────────────────────────────────────────

async function scrapeAllAccounts(page, account, acctNums) {
    const { online_access_username } = account;

    await randomSleepDuration(debug, 2, 4);

    // Grab the full account list in one call. The dashboard renders an accordion
    // panel per account — we skip the UI entirely and drive everything off the
    // JSON API the page itself uses.
    debug(`[${online_access_username}] Fetching account list...`);
    const accountsPayload = await page.evaluate(async (url) => {
        try {
            const resp = await fetch(url, { credentials: 'include' });
            if (!resp.ok) return { error: `HTTP ${resp.status} ${resp.statusText}` };
            return { data: await resp.json() };
        } catch (e) {
            return { error: e.message || String(e) };
        }
    }, ACCOUNTS_API);

    if (accountsPayload.error || !accountsPayload.data) {
        throw new Error(`Failed to fetch accounts list: ${accountsPayload.error || 'no data'}`);
    }

    const accounts = accountsPayload.data.accounts || [];
    debug(`[${online_access_username}] Found ${accounts.length} accounts on dashboard`);

    for (let i = 0; i < accounts.length; i++) {
        const acct = accounts[i];
        // The `locationId` is what the legacy scraper pulled out of the panel
        // heading's `(NNNN)` — keep using it as the filename identifier so new
        // downloads slot alongside existing files rather than duplicating.
        const fileAcctNum = acct.locationId || acct.accountNumber;

        debug(`[${online_access_username}] (${i + 1}/${accounts.length}) location=${acct.locationId} account=${acct.accountNumber}`);
        try {
            await scrapeCurrentBillForAccount(page, acct, fileAcctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${fileAcctNum}] Error scraping bill:`, err.message);
        }
        await sleep(1500);
    }
}

async function scrapeCurrentBillForAccount(page, acct, fileAcctNum, online_access_username) {
    if (!acct.locationId) {
        debug(`[${online_access_username}] Account has no locationId — skipping.`);
        return;
    }

    // Bills list → most recent first.
    const billsResult = await page.evaluate(async (url) => {
        try {
            const resp = await fetch(url, { credentials: 'include' });
            if (!resp.ok) return { error: `HTTP ${resp.status} ${resp.statusText}` };
            return { data: await resp.json() };
        } catch (e) {
            return { error: e.message || String(e) };
        }
    }, BILLS_API_PREFIX + encodeURIComponent(acct.locationId));

    if (billsResult.error || !Array.isArray(billsResult.data)) {
        debug(`[${online_access_username}][${fileAcctNum}] Bills fetch failed: ${billsResult.error || 'invalid response'}`);
        return;
    }

    const bills = billsResult.data;
    if (bills.length === 0) {
        debug(`[${online_access_username}][${fileAcctNum}] No bills available.`);
        return;
    }

    const currentBill = bills[0];
    const { statementNumber, statementDate } = currentBill;
    if (!statementNumber) {
        debug(`[${online_access_username}][${fileAcctNum}] First bill missing statementNumber — skipping.`);
        return;
    }

    debug(`[${online_access_username}][${fileAcctNum}] Fetching statement ${statementNumber} (${statementDate})...`);

    // Grab the PDF bytes in the page's authenticated session and bring them
    // back as base64 so we can write them to our vendor folder, avoiding the
    // shared Chrome downloads directory entirely.
    const pdfResult = await page.evaluate(async (url) => {
        try {
            const resp = await fetch(url, { credentials: 'include' });
            if (!resp.ok) return { error: `HTTP ${resp.status} ${resp.statusText}` };
            const blob = await resp.blob();
            return await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve({ data: reader.result.split(',')[1] });
                reader.onerror = () => resolve({ error: 'FileReader error' });
                reader.readAsDataURL(blob);
            });
        } catch (e) {
            return { error: e.message || String(e) };
        }
    }, BILL_PDF_PREFIX + encodeURIComponent(statementNumber));

    if (pdfResult.error || !pdfResult.data) {
        debug(`[${online_access_username}][${fileAcctNum}] PDF fetch failed: ${pdfResult.error || 'no data'}`);
        return;
    }

    const pdfBuffer = Buffer.from(pdfResult.data, 'base64');
    if (pdfBuffer.length < 1000 || pdfBuffer.slice(0, 4).toString() !== '%PDF') {
        debug(`[${online_access_username}][${fileAcctNum}] Response was not a valid PDF (${pdfBuffer.length} bytes).`);
        return;
    }

    const identifier = fileAcctNum || online_access_username;
    const targetBillFileName = `${vendor}_${identifier}_${formatDateToYYYYMMDD(statementDate)}.pdf`;
    const targetPath = path.join(browserHelper.__downloadPath, targetBillFileName);

    await fs.promises.writeFile(targetPath, pdfBuffer);
    debug(`[${online_access_username}][${fileAcctNum}] Saved: ${targetBillFileName} (${Math.round(pdfBuffer.length / 1024)} KB)`);

    await sleep(500);
}

async function logout(page) {
    if (!page) return;
    const logoutBtn = await page.$(dashboardSelectors.logoutSelector);
    if (!logoutBtn) {
        debug("Logout link not found on the page.");
        return;
    }

    debug("Logging out...");
    try {
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 300000 }),
            page.click(dashboardSelectors.logoutSelector),
        ]);
        await sleep(2000);
    } catch (err) {
        debug("Logout failed (ignoring):", err.message);
    }
}

main();
