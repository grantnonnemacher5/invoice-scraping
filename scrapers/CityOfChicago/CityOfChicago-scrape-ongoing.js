require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofchicago');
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

// utility_company_id = 80
const UTILITY_COMPANY_ID = 80;

// ─── Verified via Chrome inspection on 2026-04-03 ────────────────────────────
//
// Site: Server-rendered HTML at utilitybill.chicago.gov
// Auth: Cookie-based session — standard form POST login
// Note: Large municipality site — slow, clunky, potential bot protections.
//       Stealth mode enabled, generous timeouts, human-like delays.
//
// Login flow:
//   URL: https://utilitybill.chicago.gov/main/guest/
//   1. Fill input[type="text"] (Username), input[type="password"] (Password)
//   2. Click input#login.form-submit ("Login")
//   3. Success: redirects to /main/user/userhome, nav shows "Log Out" link
//
// Per-login flow (one login may have multiple accounts):
//   1. Navigate to /main/user/user_accounts/
//   2. Scrape account numbers from .divTableCell.AccountCol links
//   3. For each account:
//      a. Navigate to /main/user/document/display/latest?account={acctNum}
//      b. Wait for the Download link (a[aria-labelledby="download_button"])
//      c. Extract the PDF URL from the onclick attribute:
//         onclick="window.open('/main/content/{acctNum}_TGAL_{YYYY-MM-DD}.pdf?ref=...')"
//      d. Intercept window.open, click the Download link to trigger it
//      e. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//      f. Parse invoice date from the PDF URL (YYYY-MM-DD)
//      g. Save as CityOfChicago_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://utilitybill.chicago.gov/main/guest/";
const MY_ACCOUNTS_URL = "https://utilitybill.chicago.gov/main/user/user_accounts/";
const STATEMENT_URL_BASE = "https://utilitybill.chicago.gov/main/user/document/display/latest?account=";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    __clickUsingEvaluate: true,
    __postSubmitWaitOptions: { waitUntil: 'networkidle2' },
    args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-setuid-sandbox',
    ],
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: 'input[type="text"]',
    passwordSelector: 'input[type="password"]',
    loginButtonSelector: 'input#login.form-submit',
    loginSuccessSelector: 'a[href="/main/dologout"]',
    badCredentialsSelector: '.error',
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

            // Extra stealth: override navigator.webdriver
            await browserHelper.page.evaluateOnNewDocument(() => {
                Object.defineProperty(navigator, 'webdriver', { get: () => false });
                // Override chrome automation indicators
                window.chrome = { runtime: {} };
                // Override permissions
                const originalQuery = window.navigator.permissions.query;
                window.navigator.permissions.query = (parameters) =>
                    parameters.name === 'notifications'
                        ? Promise.resolve({ state: Notification.permission })
                        : originalQuery(parameters);
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError(
                { online_access_username: loginAccount.online_access_username, screenshots: browserHelper.screenshotLog },
                err
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 5, 10);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // Navigate to MY ACCOUNTS page to discover all accounts under this login
    debug(`[${online_access_username}] Navigating to My Accounts...`);
    await page.goto(MY_ACCOUNTS_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForSelector('.divTableCell.AccountCol a', { timeout: 60000 });
    await randomSleepDuration(debug, 3, 5);

    // Extract account numbers from the accounts list
    const siteAccounts = await page.evaluate(() => {
        const links = document.querySelectorAll('.divTableCell.AccountCol a');
        return Array.from(links).map(a => a.textContent.trim());
    });

    debug(`[${online_access_username}] Found ${siteAccounts.length} accounts on site:`, siteAccounts);

    // Filter to only accounts we need to scrape
    const accountsToScrape = siteAccounts.filter(acct => {
        const normalized = acct.replace(/-/g, '');
        return acctNums.some(target => {
            const normalizedTarget = String(target).replace(/-/g, '');
            return normalized === normalizedTarget || acct === String(target);
        });
    });

    debug(`[${online_access_username}] ${accountsToScrape.length} accounts match scrape targets:`, accountsToScrape);

    // If no specific matches, scrape all accounts from the site
    const finalAccounts = accountsToScrape.length > 0 ? accountsToScrape : siteAccounts;

    for (const acctNum of finalAccounts) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, acctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum, screenshots: browserHelper.screenshotLog }, err);
        }
        await randomSleepDuration(debug, 4, 8);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {

    // ── 1. Navigate to the latest statement page for this account ────────────
    // Use 'domcontentloaded' instead of 'networkidle2' because some accounts
    // render the bill as an embedded PDF viewer which keeps connections open
    // indefinitely, causing networkidle2 to never resolve.
    const statementUrl = STATEMENT_URL_BASE + encodeURIComponent(acctNum);
    debug(`[${username}][${acctNum}] Navigating to latest statement: ${statementUrl}`);
    await page.goto(statementUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await randomSleepDuration(debug, 3, 6);

    // ── 2. Wait for the Download link to appear ──────────────────────────────
    // This is the real readiness gate — the page is usable once this element exists.
    // The Download link: <a aria-labelledby="download_button" href="javascript:void(0)" onclick="window.open('...')">Download</a>
    await page.waitForSelector('a[aria-labelledby="download_button"]', { timeout: 60000 });
    debug(`[${username}][${acctNum}] Download button found`);

    // ── 3. Extract PDF URL from the Download link's onclick attribute ─────────
    const pdfInfo = await page.evaluate(() => {
        const downloadLink = document.querySelector('a[aria-labelledby="download_button"]');
        if (!downloadLink) return null;

        const onclick = downloadLink.getAttribute('onclick');
        if (!onclick) return null;

        // Extract URL from: window.open('/main/content/...')
        const urlMatch = onclick.match(/window\.open\(['"]([^'"]+)['"]\)/);
        if (!urlMatch) return null;

        const pdfPath = urlMatch[1];

        // Extract date from the PDF filename: {acctNum}_TGAL_{YYYY-MM-DD}.pdf
        const dateMatch = pdfPath.match(/(\d{4})-(\d{2})-(\d{2})\.pdf/);
        const invoiceDate = dateMatch ? `${dateMatch[1]}${dateMatch[2]}${dateMatch[3]}` : null;

        return { pdfPath, invoiceDate };
    });

    if (!pdfInfo || !pdfInfo.pdfPath) {
        debug(`[${username}][${acctNum}] Could not extract PDF URL from Download button — skipping`);
        return;
    }

    debug(`[${username}][${acctNum}] PDF path: ${pdfInfo.pdfPath}`);

    // ── 4. Determine invoice date ─────────────────────────────────────────────
    let invoiceDate = pdfInfo.invoiceDate;

    // Fallback: try to parse from "Invoice Date" text in sidebar
    if (!invoiceDate) {
        invoiceDate = await page.evaluate(() => {
            const bodyText = document.body.innerText;
            // Try "Invoice Date:\nMarch 30, 2026" pattern
            const match = bodyText.match(/Invoice Date[:\s]*([A-Za-z]+ \d{1,2},? \d{4})/);
            if (!match) return null;
            const d = new Date(match[1]);
            if (isNaN(d.getTime())) return null;
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            return `${yyyy}${mm}${dd}`;
        });
    }

    // Fallback: try Date_Col from the documents table on dashboard
    if (!invoiceDate) {
        invoiceDate = await page.evaluate(() => {
            const dateCell = document.querySelector('.divTableCell.Date_Col');
            if (!dateCell) return null;
            const match = dateCell.textContent.trim().match(/(\d{2})\/(\d{2})\/(\d{4})/);
            return match ? `${match[3]}${match[1]}${match[2]}` : null;
        });
    }

    if (!invoiceDate) {
        debug(`[${username}][${acctNum}] Could not determine invoice date — skipping`);
        return;
    }

    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}`);

    // ── 5. Fetch the PDF ──────────────────────────────────────────────────────
    // Build full URL from relative path
    const fullPdfUrl = new URL(pdfInfo.pdfPath, 'https://utilitybill.chicago.gov').href;
    debug(`[${username}][${acctNum}] Fetching PDF: ${fullPdfUrl}`);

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
        }, fullPdfUrl);
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 6. Save file ──────────────────────────────────────────────────────────
    // Use account number without dashes for filename
    const acctNumForFile = acctNum.replace(/-/g, '');
    const targetFileName = `${vendor}_${acctNumForFile}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
