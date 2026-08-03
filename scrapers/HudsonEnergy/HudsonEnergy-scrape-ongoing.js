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

// ─── Re-verified via Chrome inspection on 2026-07-09 ─────────────────────────
//
// Portal: https://account.hudsonenergy.net/  — REBUILT as a React SPA (Vite).
// The old AngularJS app is gone: no ng-* attributes, no angular.element/scope.
// Class names are CSS-module hashed (e.g. "_account-card_wideo_62"); the hash
// suffix changes per build, so only match on stable prefixes via [class*=...].
// Auth: Cookie-based session (unchanged)
//
// Login flow:
//   1. Navigate to https://account.hudsonenergy.net/
//   2. Fill #username and #password (ids survived the rebuild), then click
//      button[type="submit"] — the old #btnLogin id is GONE; the new button
//      has no id, only a hashed class (_login-btn_glprj_*) and text "Sign In".
//      Verified live 2026-07-09: it is the only <button> on the login page.
//   3. Real navigation to /MyAccount (account selection list)
//   loginSuccessSelector: 'button[class*="account-card-select-btn"]'
//
// Account selection:
//   URL: https://account.hudsonenergy.net/MyAccount
//   - Each account renders as div[class^="_account-card_"], expanded by
//     default, containing text "Account #: {acctNum}" and a Select button
//     button[class*="account-card-select-btn"]
//   - Strategy: wait for the card whose text contains the account number,
//     then click its Select button
//   - Clicking Select triggers a REAL page navigation (marker test confirmed)
//     to /MyAccount/AccountDetails/ — waitForNavigation still valid
//
// Account details page:
//   URL: https://account.hudsonenergy.net/MyAccount/AccountDetails/
//   - Billing history lives in React fiber state on an ancestor of the
//     "View current bill" anchor (found via walking fiber.return and each
//     fiber's memoizedState hook chain for an array whose [0].BillDate is set)
//   - Same data shape as the old Angular scope: BillDate = ISO string → YYYYMMDD
//   - NOTE: bills[0].BillPDFURL is a placeholder (samplebill.pdf) — do not use
//
// Bill PDF download (UNCHANGED — verified working):
//   - Clicking "View current bill" → API call → window.open(
//       'https://account.hudsonenergy.net/Docs/{uuid}.pdf')
//   - We intercept window.open before clicking to capture the URL without
//     opening a popup, then fetch the PDF in-page with session cookies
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
    loginButtonSelector: 'button[type="submit"]',
    loginSuccessSelector: 'button[class*="account-card-select-btn"]',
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

    // Wait for this specific account's card — the list loads lazily and can
    // take a long time. 120s timeout reflects the user-reported lag.
    // Cards render expanded by default with "Account #: {acctNum}" visible.
    debug(`[${acctNum}] Waiting for account card for ${acctNum}...`);
    await page.waitForFunction(
        (acctNum) => {
            const cards = Array.from(document.querySelectorAll('[class*="_account-card_"]'))
                .filter((el) => el.className.startsWith("_account-card_"));
            return cards.some((el) => el.textContent.includes(`Account #: ${acctNum}`));
        },
        { timeout: 120000, polling: 2000 },
        acctNum
    );

    await randomSleepDuration(debug, 1, 2);

    // Find the card containing this account number and click its Select button
    const clicked = await page.evaluate((acctNum) => {
        const cards = Array.from(document.querySelectorAll('[class*="_account-card_"]'))
            .filter((el) => el.className.startsWith("_account-card_"));
        const card = cards.find((el) => el.textContent.includes(`Account #: ${acctNum}`));
        const btn = card?.querySelector('button[class*="select-btn"]');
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

    // Install a helper that finds the billing history array in React fiber
    // state: walk up from the "View current bill" anchor via fiber.return,
    // scanning each fiber's memoizedState hook chain for an array of bills.
    await page.evaluate(() => {
        window.__getBillingHistory = () => {
            const link = Array.from(document.querySelectorAll("a"))
                .find((a) => a.textContent.trim() === "View current bill");
            if (!link) return null;
            const fiberKey = Object.keys(link).find((k) => k.startsWith("__reactFiber"));
            if (!fiberKey) return null;
            let fiber = link[fiberKey];
            for (let hops = 0; fiber && hops < 40; hops++, fiber = fiber.return) {
                let st = fiber.memoizedState;
                for (let i = 0; st && i < 30; i++, st = st.next) {
                    const v = st.memoizedState;
                    if (Array.isArray(v) && v.length > 0 && v[0] && v[0].BillDate) return v;
                }
            }
            return null;
        };
    });

    // Wait for the link to render AND the billing data to populate — this is
    // the async data load that the user flagged as slow. Poll every 2s.
    debug(`[${acctNum}] Waiting for billing history data...`);
    await page.waitForFunction(
        () => {
            const bills = window.__getBillingHistory();
            return bills && bills[0] && bills[0].BillDate;
        },
        { timeout: 90000, polling: 2000 }
    );

    // Extract bill date from React state
    const billInfo = await page.evaluate(() => {
        const bill = window.__getBillingHistory()[0];
        const rawDate = bill.BillDate; // e.g. "2026-07-01T00:00:00"
        const invoiceDate = rawDate.substring(0, 10).replace(/-/g, ""); // → "20260701"
        return { invoiceDate };
    });

    debug(`[${acctNum}] Invoice date: ${billInfo.invoiceDate}`);

    // Intercept window.open so the PDF URL is captured without a popup tab
    await page.evaluate(() => {
        window._hudsonPdfUrl = null;
        const origOpen = window.open;
        window.open = function (url) {
            window._hudsonPdfUrl = url;
            // Do not open the popup — we'll fetch it directly
        };
    });

    // Click "View current bill" — triggers the GetBillPDF API call
    debug(`[${acctNum}] Clicking View current bill...`);
    await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll("a"))
            .find((a) => a.textContent.trim() === "View current bill");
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
