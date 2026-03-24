require("dotenv").config();
const path = require("path");
const fs = require("fs").promises;
const debug = require("debug")("ep-scraper:hudsonenergy");
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 56
const UTILITY_COMPANY_ID = 56;

// ─── Verified via Chrome inspection on 2026-03-21 ────────────────────────────
//
// Portal: https://account.hudsonenergy.net/  (Angular SPA — NOT www.myhudson.net)
// Auth: Cookie-based session
//
// Login flow:
//   1. Navigate to https://account.hudsonenergy.net/
//   2. Fill #username and #password via native setter + input event
//   3. Click #btnLogin
//   4. Wait for navigation to /MyAccount (account selection list)
//   loginSuccessSelector: '.account-info.account-list-item'
//
// Account selection (SLOW — up to ~60s for full list to render):
//   URL: https://account.hudsonenergy.net/MyAccount
//   - ng-repeat="accountListItem in AccountMasterSubList" generates the list
//   - Each account has an anchor a[href="#collapse{acctNum}"] inside
//     .account-info.account-list-item
//   - Strategy: wait for a[href="#collapse{acctNum}"] up to 120s, then
//     find that item's button.mt-20 (the "Select" button) and click it
//   - After click: navigates to /MyAccount/AccountDetails/
//
// Account details page (SLOW — Angular loads billing data async):
//   URL: https://account.hudsonenergy.net/MyAccount/AccountDetails/
//   - Wait for [ng-click*="GetBillPDF"] to be visible (up to 90s)
//   - Wait via waitForFunction for BillingHistory[0] to be populated
//   - BillingHistory[0].BillDate = ISO date string → YYYYMMDD
//   - MyAccountDetails.CompanyID = 11 (used in API URL, but not needed directly)
//
// Bill PDF download:
//   - Clicking [ng-click*="GetBillPDF"] triggers:
//       POST /PortalApi//api/BillingDetails/GetBillPDF/{companyID}
//       → Angular calls window.open('https://account.hudsonenergy.net/Docs/{uuid}.pdf')
//   - We intercept window.open before clicking to capture the URL without
//     opening a popup (which requires separate tab handling in Puppeteer)
//   - Then fetch the PDF using in-page fetch() with session credentials
//     (same-origin cookies are included automatically)
//   - Save as HudsonEnergy_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://account.hudsonenergy.net/";
const ACCOUNT_LIST_URL = "https://account.hudsonenergy.net/MyAccount";
const ACCOUNT_DETAILS_URL = "https://account.hudsonenergy.net/MyAccount/AccountDetails/";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __waitForSelectorVisible: undefined,
    __postSubmitWaitOptions: 60 * 1000,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    scraperId: 56,
    headless: false,
    userDataDir: `${process.cwd()}\\chrome-data-dir`,
    args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"'],
};

// ─── Login details ─────────────────────────────────────────────────────────────
// browserHelper.logIn() handles: fill username/password, click submit,
// wait for loginSuccessSelector. For Angular, native setter events are
// required to trigger ng-model binding — browserHelper handles this when
// __clickUsingEvaluate is true.
let loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: "#username",
    passwordSelector: "#password",
    loginButtonSelector: "#btnLogin",
    loginSuccessSelector: ".account-info.account-list-item",
    badCredentialsSelector: ".alert-danger, .error-msg, [ng-show*='Error']:not(.ng-hide)",
    invalidFormDataEntered: ".alert-danger",
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID, { dateThreshold: 30 });

    for (const account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${account.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${account.online_access_username}] Logged in`);
            await scrapeLogin(browserHelper.page, acctNums);
        } catch (err) {
            debug(`[${account.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: account.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${account.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, acctNums) {
    for (const acctNum of acctNums) {
        debug(`[${acctNum}] Starting...`);
        try {
            await selectAccount(page, acctNum);
            await scrapeAccount(page, acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Navigate to account list and select the given account ────────────────────
// The account list (AccountMasterSubList) can take up to ~60s to fully render.
// We wait for the specific anchor for this account number before clicking Select.
async function selectAccount(page, acctNum) {
    debug(`[${acctNum}] Navigating to account list...`);
    await page.goto(ACCOUNT_LIST_URL, { waitUntil: "networkidle0", timeout: 60000 });

    // Wait for this specific account's anchor — the list loads lazily and can
    // take a long time. 120s timeout reflects the user-reported lag.
    debug(`[${acctNum}] Waiting for account list to include #collapse${acctNum}...`);
    await page.waitForSelector(`a[href="#collapse${acctNum}"]`, {
        visible: true,
        timeout: 120000,
    });

    await randomSleepDuration(debug, 1, 2);

    // Find the list item containing this account's anchor and click its Select button
    const clicked = await page.evaluate((acctNum) => {
        const items = Array.from(document.querySelectorAll(".account-info.account-list-item"));
        const item = items.find((el) => el.querySelector(`a[href="#collapse${acctNum}"]`));
        const btn = item?.querySelector("button.mt-20");
        if (btn) {
            btn.click();
            return true;
        }
        return false;
    }, acctNum);

    if (!clicked) {
        throw new Error(`[${acctNum}] Select button not found in account list`);
    }

    debug(`[${acctNum}] Clicked Select — waiting for account details page...`);

    // Wait for navigation to account details
    await page.waitForNavigation({ waitUntil: "networkidle0", timeout: 60000 });

    // Extra guard: confirm we landed on AccountDetails
    await page.waitForFunction(
        () => window.location.href.includes("AccountDetails"),
        { timeout: 30000 }
    );

    debug(`[${acctNum}] On AccountDetails page`);
}

// ─── Download the current bill for the selected account ───────────────────────
// Waits for billing history to populate in Angular scope (also slow), intercepts
// window.open to capture the PDF URL, then fetches and saves the file.
async function scrapeAccount(page, acctNum) {
    debug(`[${acctNum}] Waiting for View Current Bill link...`);

    // Wait for the Angular link to be visible
    await page.waitForSelector('[ng-click*="GetBillPDF"]', {
        visible: true,
        timeout: 90000,
    });

    // Wait for Angular's BillingHistory[0] to be populated — this is the async
    // data load that the user flagged as slow. Poll every 2s, up to 90s total.
    debug(`[${acctNum}] Waiting for billing history data...`);
    await page.waitForFunction(
        () => {
            const el = document.querySelector('[ng-click*="GetBillPDF"]');
            if (!el) return false;
            const scope = angular.element(el).scope();
            return scope && scope.BillingHistory && scope.BillingHistory.length > 0 && scope.BillingHistory[0].BillDate;
        },
        { timeout: 90000, polling: 2000 }
    );

    // Extract bill date and account details from Angular scope
    const billInfo = await page.evaluate(() => {
        const el = document.querySelector('[ng-click*="GetBillPDF"]');
        const scope = angular.element(el).scope();
        const bill = scope.BillingHistory[0];
        const rawDate = bill.BillDate; // e.g. "2026-02-25T00:00:00"
        const invoiceDate = rawDate.substring(0, 10).replace(/-/g, ""); // → "20260225"
        return {
            invoiceDate,
            acctNum: scope.MyAccountDetails?.AccountNumber,
        };
    });

    debug(`[${acctNum}] Invoice date: ${billInfo.invoiceDate} (account: ${billInfo.acctNum})`);

    // Intercept window.open so the PDF URL is captured without a popup tab
    await page.evaluate(() => {
        window._hudsonPdfUrl = null;
        const origOpen = window.open;
        window.open = function (url) {
            window._hudsonPdfUrl = url;
            // Do not open the popup — we'll fetch it directly
        };
    });

    // Click "View current bill" — triggers GetBillPDF(BillingHistory[0])
    debug(`[${acctNum}] Clicking View current bill...`);
    await page.evaluate(() => {
        const link = document.querySelector('[ng-click*="GetBillPDF"]');
        link.click();
    });

    // Wait for window.open to fire with the PDF URL (Angular makes an API call first)
    debug(`[${acctNum}] Waiting for PDF URL from window.open...`);
    await page.waitForFunction(() => !!window._hudsonPdfUrl, {
        timeout: 60000,
        polling: 1000,
    });

    const pdfUrl = await page.evaluate(() => window._hudsonPdfUrl);
    debug(`[${acctNum}] PDF URL: ${pdfUrl}`);

    // Fetch the PDF using in-page fetch with session cookies (same origin)
    debug(`[${acctNum}] Fetching PDF...`);
    const pdfBase64 = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error(`PDF fetch failed: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = "";
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }, pdfUrl);

    const buffer = Buffer.from(pdfBase64, "base64");
    if (!buffer || buffer.length < 1000) {
        throw new Error(`[${acctNum}] PDF too small (${buffer?.length} bytes) — likely an error page`);
    }

    const targetFileName = `${vendor}_${acctNum}_${billInfo.invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);

    debug(`[${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
