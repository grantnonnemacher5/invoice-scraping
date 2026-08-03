require("dotenv").config();
const debug = require('debug')('ep-scraper:atmosenergy');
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

const UTILITY_COMPANY_ID = 44;
const SCRAPER_ID = 3;

// Logins where the downloaded PDF is a summary bill covering multiple
// accounts — filename should use the username instead of an individual
// account number.
const SUMMARY_ACCOUNTS = ["fr5300"];

// ─── Bill PDF endpoint ──────────────────────────────────────────────────────
// Verified via Chrome inspection on 2026-04-22 (mcourson login):
//   GET https://www.atmosenergy.com/accountcenter/urlfetch/viewPdf.html?printDoc=<billId>
//     → 200, Content-Disposition: filename="my.pdf", body is the raw PDF
// where <billId> is the `id` attribute on the `<span class="viewPdf">` that
// wraps the "View Bills" anchor for each row on FinancialTransaction.html.
//
// The page's own "View Bills" click handler calls popupPdf(billId), which
// does window.open(url, "_blank", ...). In headful Chrome this renders the
// PDF inline in the popup rather than triggering a download, so we bypass
// the click entirely and fetch the PDF in the page's authenticated session.
const PDF_URL_PATH = '/accountcenter/urlfetch/viewPdf.html?printDoc=';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    scraperId: SCRAPER_ID,
};

let loginDetails = {
    loginUrl: 'https://www.atmosenergy.com/accountcenter/logon/login.html',
    usernameSelector: '#username',
    passwordSelector: '#password',
    loginButtonSelector: '#authenticate_button_Login',
    // After login the dashboard shows either a "View All Bills" link (single-
    // account logins) or a list of per-account links (multi-account logins).
    loginSuccessSelector: "a[title='View All Bills'], a[href*='/accountcenter/landing/singleAccount.html?accountNumber']",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountLinks: 'a.btnCommon.btnCompact',
    viewAllBillsSelector: "a[title='View All Bills']",
    pdfLinkSelector: '.viewPdf a',
    logoutSelector: '.logoutBtn a',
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
            await scrapeGlobalAccount(browserHelper.page, account, acctNums);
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

async function scrapeGlobalAccount(page, account, acctNums) {
    const { online_access_username, acct_num } = account;

    await randomSleepDuration(debug, 2, 4);

    // Collect unique "singleAccount" links from the dashboard
    debug(`[${online_access_username}] Looking for account links...`);
    let accountLinks = await page.$$eval(dashboardSelectors.accountLinks, anchors => {
        return [...new Set(
            anchors
                .map(a => a.href)
                .filter(href => /singleAccount/.test(href))
        )];
    });

    // Filter to only the accounts we care about
    accountLinks = accountLinks.filter(link => acctNums.some(num => link.includes(num)));
    debug(`[${online_access_username}] Account links matching target acctNums: ${accountLinks.length}`);

    // Single-account logins land directly on a page that already has the
    // "View All Bills" link — fall back to scraping the current URL.
    if (!accountLinks.length) {
        accountLinks.push(page.url());
    }

    for (let i = 0; i < accountLinks.length; i++) {
        const accountLink = accountLinks[i];
        const params = new URLSearchParams(new URL(accountLink).search);
        const acctNum = params.get('accountNumber');

        debug(`[${online_access_username}] Navigating to account page (${i + 1}/${accountLinks.length}): ${acctNum || '(no acctNum param)'}`);
        try {
            await scrapeSingleAccount(page, accountLink, acctNum, acctNums, online_access_username, acct_num);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error scraping account:`, err.message);
        }
        await sleep(4000);
    }
}

async function scrapeSingleAccount(page, accountLink, acctNum, acctNums, online_access_username, fallbackAcctNum) {
    // Navigate to the account's landing page
    await page.goto(accountLink, { waitUntil: 'networkidle0', timeout: 300000 });

    // Click through to the "View All Bills" listing
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 300000 }),
        page.click(dashboardSelectors.viewAllBillsSelector),
    ]);

    // Only process this account if it's in our target list, or if acctNum was
    // not parsable from the URL (single-account fallback path).
    if (!(acctNums.includes(acctNum) || !acctNum)) {
        debug(`[${online_access_username}] Account ${acctNum} not in target list — skipping download.`);
        return;
    }

    // Grab the most recent bill's ID (on `<span class="viewPdf" id="<billId>">`)
    // and the date in the first cell of the same row. `popupPdf(billId)` is
    // what the site calls on click — we use the billId to fetch the PDF
    // directly rather than letting Chrome open it in a popup tab.
    const billInfo = await page.evaluate(() => {
        const span = document.querySelector('span.viewPdf');
        if (!span) return null;
        const tr = span.closest('tr');
        return {
            billId: span.id || null,
            dueDate: tr?.children[0]?.textContent?.trim() || null,
        };
    });

    if (!billInfo || !billInfo.billId) {
        debug(`[${online_access_username}] No bill found for account ${acctNum}.`);
        return;
    }

    debug(`[${online_access_username}][${acctNum}] Fetching bill ${billInfo.billId} (${billInfo.dueDate})...`);

    // Fetch the PDF in the page's authenticated session and bring the bytes
    // back as base64 so we can write them to disk in our vendor folder,
    // avoiding Chrome's shared download directory entirely.
    const result = await page.evaluate(async (billId, pdfPath) => {
        try {
            const url = new URL(pdfPath + encodeURIComponent(billId), window.location.origin).href;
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
    }, billInfo.billId, PDF_URL_PATH);

    if (result.error || !result.data) {
        debug(`[${online_access_username}][${acctNum}] PDF fetch failed: ${result.error || 'no data'}`);
        return;
    }

    const pdfBuffer = Buffer.from(result.data, 'base64');
    if (pdfBuffer.length < 1000 || pdfBuffer.slice(0, 4).toString() !== '%PDF') {
        debug(`[${online_access_username}][${acctNum}] Response was not a valid PDF (${pdfBuffer.length} bytes).`);
        return;
    }

    const identifier = SUMMARY_ACCOUNTS.includes(online_access_username)
        ? online_access_username
        : (acctNum || fallbackAcctNum || online_access_username);

    const targetBillFileName = `${vendor}_${identifier}_${formatDateToYYYYMMDD(billInfo.dueDate)}.pdf`;
    const targetPath = path.join(browserHelper.__downloadPath, targetBillFileName);

    await fs.promises.writeFile(targetPath, pdfBuffer);
    debug(`[${online_access_username}][${acctNum}] Saved: ${targetBillFileName} (${Math.round(pdfBuffer.length / 1024)} KB)`);

    await sleep(1000);
}

async function logout(page) {
    if (!page) return;
    const logoutBtn = await page.$(dashboardSelectors.logoutSelector);
    if (!logoutBtn) return;

    debug("Logging out...");
    try {
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 300000 }),
            page.click(dashboardSelectors.logoutSelector),
        ]);
        await sleep(3000);
    } catch (err) {
        debug("Logout failed (ignoring):", err.message);
    }
}

main();
