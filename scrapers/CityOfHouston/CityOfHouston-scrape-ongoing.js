require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofhouston');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 247 (from CityOfHouston_account_data.csv)
const UTILITY_COMPANY_ID = 247;
const SCRAPER_ID = 0; // per project convention - not well maintained

// ─── City of Houston Water Bills ─ verified via Chrome 2026-04-14 ────────────
//
// Portal: Infor Public Sector Dynamic Portal (ASP.NET MVC), site root
//   https://www.houstonwaterbills.houstontx.gov/ProdDP/
//
// ACCOUNT-NUMBER FORMAT
//   Our DB stores 12-digit numbers as NNNN-NNNN-NNNN (e.g. 4328-4614-8026).
//   The site displays/keys accounts by the first 11 digits only
//   (e.g. "43284614802"). We match site accounts against DB accounts by
//   comparing the first 11 digits (dashes stripped) and save files using
//   the full 12-digit number from the DB.
//
// USERNAMES
//   Observed that a stray invisible character (U+200B / U+200C / NBSP, etc.)
//   in the CSV broke the email login. We sanitize the username before typing.
//
// FLOW (verified end-to-end):
//   1. GET  /ProdDP/PortalAccount/DefaultLogin     — login form
//        #UserName, #Password, #submitLogin
//      Login failure keeps us on /DefaultLogin with
//        "The Email Id or password provided is incorrect."
//      Login success lands on /ProdDP/Billing (Select Billing Account).
//
//   2. GET  /ProdDP/Billing                        — Select Billing Account
//      Each account is listed once as:
//        "SELECT  Account# 43284614802
//         18500 KATY FWY #A HOUSTON TX 77084-0000"
//      The SELECT anchor href is
//        /ProdDP/Billing/MyUtilityPortal/MyUtilityPortal/{11digitAcct}
//      (there is also a sibling <button>, but we click the <a> per project
//      convention — human-like link navigation.)
//
//   3. Clicking SELECT navigates to /ProdDP/Billing/MyUtilityPortal/MyAccountSummary
//      — the account is now the "current" account in the session.
//
//   4. GET  /ProdDP/Billing/TransactionHistory/TransactionHistory
//      The transaction table rows for Bills have 9 cells:
//        [ billDate, amount, "", "", dueDate, billNumber, "", "", "View/Print Bill" ]
//      The billNumber cell AND the "View/Print Bill" cell each link to
//        /ProdDP/Billing/UB/ViewCurrentStatement/{billNumber}
//      which responds with Content-Type: application/pdf (verified).
//
// FILE NAMING
//   {vendor}_{fullDbAcctNoDashes}_{YYYYMMDD}.pdf

const LOGIN_URL        = 'https://www.houstonwaterbills.houstontx.gov/ProdDP/PortalAccount/DefaultLogin';
const ACCOUNT_LIST_URL = 'https://www.houstonwaterbills.houstontx.gov/ProdDP/Billing';
const TRANSACTIONS_URL = 'https://www.houstonwaterbills.houstontx.gov/ProdDP/Billing/TransactionHistory/TransactionHistory';
const LOGOFF_URL       = 'https://www.houstonwaterbills.houstontx.gov/ProdDP/PortalAccount/LogOff';

const SELECTORS = {
    usernameInput:     '#UserName',
    passwordInput:     '#Password',
    submitLogin:       '#submitLogin',
    loggedInIndicator: 'a[href*="/PortalAccount/LogOff"]',
    // Account list: each SELECT link on /ProdDP/Billing
    accountSelectLink: 'a[href*="/Billing/MyUtilityPortal/MyUtilityPortal/"]',
    // Transaction history: any link to /Billing/UB/ViewCurrentStatement/
    viewBillLink:      'a[href*="/Billing/UB/ViewCurrentStatement/"]',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-setuid-sandbox',
    ],
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account numbers to process across ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getNewPage();
            await page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });

            // Route any browser-initiated PDF downloads into the vendor folder.
            await page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: browserHelper.__downloadPath,
            });

            // Light stealth for consistency with sibling scrapers.
            await page.evaluateOnNewDocument(() => {
                Object.defineProperty(navigator, 'webdriver', { get: () => false });
                window.chrome = { runtime: {} };
            });

            await login(page, loginAccount);
            await scrapeAllAccountsForLogin(page, loginAccount);

            // Clean logoff so the next login in this browser starts fresh.
            try {
                await page.goto(LOGOFF_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
            } catch (_) { /* ignore */ }
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError(
                { ...baseError, screenshots: browserHelper.screenshotLog },
                err
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 7);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ────────────────────────────────────────────────────────────────────
async function login(page, loginAccount) {
    const { online_access_password } = loginAccount;
    // Strip invisible chars (zero-width, BOM, NBSP) that can sneak in via the
    // CSV and silently break the login. Observed live: 2026-04-14.
    const online_access_username = sanitizeInvisible(loginAccount.online_access_username);

    debug(`[${online_access_username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.usernameInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 4);

    // Clear + type username
    await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.value = ''; }, SELECTORS.usernameInput);
    await page.type(SELECTORS.usernameInput, online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    // Password
    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 15000 });
    await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.value = ''; }, SELECTORS.passwordInput);
    await page.type(SELECTORS.passwordInput, online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    // Submit via evaluate() click per project convention.
    debug(`[${online_access_username}] Submitting login...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((sel) => {
            const btn = document.querySelector(sel);
            if (btn) btn.click();
        }, SELECTORS.submitLogin),
    ]);

    // Detect failed login.
    const loginFailed = await page.evaluate(() => {
        if (!window.location.href.includes('/PortalAccount/DefaultLogin')) return false;
        const txt = (document.body.innerText || '').toLowerCase();
        return txt.includes('email id or password') || txt.includes('incorrect');
    });
    if (loginFailed) {
        throw new Error('Login failed — incorrect email/password');
    }

    await page.waitForSelector(SELECTORS.loggedInIndicator, { timeout: 45000 }).catch(() => null);
    debug(`[${online_access_username}] Logged in — current URL: ${page.url()}`);
    await randomSleepDuration(debug, 2, 4);
}

// ─── Iterate the target accounts for this login ──────────────────────────────
async function scrapeAllAccountsForLogin(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Target DB account numbers: ${JSON.stringify(acct_nums)}`);
    if (!acct_nums || !acct_nums.length) {
        debug(`[${online_access_username}] No target accounts — nothing to scrape`);
        return;
    }

    for (const target of acct_nums) {
        // DB is 12 digits (with dashes); site shows first 11 digits.
        const fullDbAcct = String(target).replace(/-/g, '');        // 12 digits, no dashes
        const siteAcct11 = fullDbAcct.slice(0, 11);

        try {
            await downloadLatestBillForAccount(page, {
                fullDbAcct,
                siteAcct11,
                dbDisplay: target,
                username: online_access_username,
            });
        } catch (err) {
            debug(`[${online_access_username}][${target}] Error: ${err.message}`);
            await savePuppeteerError(
                {
                    utility_company_scraper_id: SCRAPER_ID,
                    online_access_username,
                    acct_num: target,
                    screenshots: browserHelper.screenshotLog,
                },
                err
            );
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Select an account + download its most recent bill ────────────────────────
async function downloadLatestBillForAccount(page, ctx) {
    const { fullDbAcct, siteAcct11, dbDisplay, username } = ctx;

    // Step 1: go to the Select Billing Account page and click the SELECT
    // link matching this account's first 11 digits.
    debug(`[${username}][${dbDisplay}] Navigating to account list...`);
    await page.goto(ACCOUNT_LIST_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector(SELECTORS.accountSelectLink, { timeout: 45000 });
    await randomSleepDuration(debug, 2, 4);

    const clicked = await page.evaluate((selector, acct11) => {
        const links = Array.from(document.querySelectorAll(selector));
        const target = links.find(a => {
            const m = (a.getAttribute('href') || '').match(/\/MyUtilityPortal\/(\d{11})/);
            return m && m[1] === acct11;
        });
        if (!target) return { ok: false, reason: 'no-matching-link' };
        const href = target.href;
        target.click();
        return { ok: true, href };
    }, SELECTORS.accountSelectLink, siteAcct11);

    if (!clicked.ok) {
        throw new Error(`Account ${siteAcct11} not found on Select Billing Account page (${clicked.reason})`);
    }
    debug(`[${username}][${dbDisplay}] Clicked SELECT → ${clicked.href}`);

    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null);
    await randomSleepDuration(debug, 2, 4);

    // Step 2: navigate to Transaction History for the selected account.
    debug(`[${username}][${dbDisplay}] Navigating to transaction history...`);
    await page.goto(TRANSACTIONS_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector(SELECTORS.viewBillLink, { timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);

    // Step 3: scrape bill rows. A bill row exposes:
    //   cells[0] = billDate (MM/DD/YYYY)
    //   cells[5] = billNumber (also the link text)
    //   a View/Print Bill anchor → /Billing/UB/ViewCurrentStatement/{billNumber}
    const bills = await page.evaluate((viewBillSel) => {
        const rows = Array.from(document.querySelectorAll('tr'));
        const out = [];
        for (const row of rows) {
            const link = row.querySelector(viewBillSel);
            if (!link) continue;
            const cells = Array.from(row.querySelectorAll('td')).map(td => (td.innerText || '').trim());
            const billDate = cells[0] || '';
            const billNum  = (link.href.match(/ViewCurrentStatement\/(\d+)/) || [])[1] || cells[5] || '';
            out.push({ billDate, billNum, href: link.href });
        }
        return out;
    }, SELECTORS.viewBillLink);

    if (!bills.length) {
        throw new Error(`No bills found in transaction history for account ${siteAcct11}`);
    }
    debug(`[${username}][${dbDisplay}] Found ${bills.length} bill(s). Most recent: ${JSON.stringify(bills[0])}`);

    // Pick the most recent bill by parsed date (fall back to first row, which
    // is typically newest-first in this portal).
    const ranked = bills
        .map(b => ({ ...b, yyyymmdd: normalizeDate(b.billDate) }))
        .filter(b => !!b.yyyymmdd)
        .sort((a, b) => b.yyyymmdd.localeCompare(a.yyyymmdd));
    const latest = ranked[0] || bills[0];
    const invoiceDate = latest.yyyymmdd || todayYYYYMMDD();
    debug(`[${username}][${dbDisplay}] Picked bill ${latest.billNum} dated ${latest.billDate} → ${invoiceDate}`);

    // Step 4: download the PDF. We always click the "View/Print Bill" link
    // via evaluate() (human-like nav). The response is served as
    // Content-Type: application/pdf (verified), which Chrome either displays
    // in its PDF viewer or auto-downloads depending on settings. In either
    // case we watch the download folder AND keep an in-page fetch fallback
    // that carries the session cookies.
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    const existing = new Set(
        (await fs.readdir(browserHelper.__downloadPath).catch(() => []))
            .filter(f => /\.pdf$/i.test(f))
    );

    const newTabPromise = waitForNewTab(page.browserContext(), 30000);

    await page.evaluate((billNum) => {
        const re = new RegExp(`/Billing/UB/ViewCurrentStatement/${billNum}(?:[/?]|$)`);
        const a = Array.from(document.querySelectorAll('a'))
            .find(x => re.test(x.getAttribute('href') || ''));
        if (a) a.click();
    }, latest.billNum);

    let pdfTab = null;
    try { pdfTab = await newTabPromise; } catch (_) { /* link may not open a new tab */ }

    if (pdfTab) {
        try {
            await pdfTab._client().send('Page.setDownloadBehavior', {
                behavior: 'allow',
                downloadPath: browserHelper.__downloadPath,
            });
        } catch (_) { /* ignore */ }
        await sleep(3000);
    }

    let pdfBuffer = null;
    try {
        const newFile = await waitForNewPdf(
            browserHelper.__downloadPath,
            existing,
            { timeoutMs: 45000 }
        );
        pdfBuffer = await fs.readFile(path.join(browserHelper.__downloadPath, newFile));
        await fs.unlink(path.join(browserHelper.__downloadPath, newFile)).catch(() => null);
        debug(`[${username}][${dbDisplay}] Captured PDF via download (${pdfBuffer.length} bytes)`);
    } catch (_) {
        // Fallback: fetch the PDF URL via the page's fetch() so cookies apply.
        const fullUrl = latest.href;
        debug(`[${username}][${dbDisplay}] Falling back to in-page fetch: ${fullUrl}`);
        const base64 = await (pdfTab || page).evaluate(async (url) => {
            const r = await fetch(url, { credentials: 'include' });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const bytes = new Uint8Array(await r.arrayBuffer());
            let bin = '';
            const CHUNK = 8192;
            for (let i = 0; i < bytes.length; i += CHUNK) {
                bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
            }
            return btoa(bin);
        }, fullUrl);
        pdfBuffer = Buffer.from(base64, 'base64');
    }

    if (pdfTab) { try { await pdfTab.close(); } catch (_) {} }

    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(`PDF too small for ${siteAcct11} (${pdfBuffer ? pdfBuffer.length : 0} bytes)`);
    }

    // Step 5: save with the canonical DB-format filename.
    const targetFileName = `${vendor}_${fullDbAcct}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${username}][${dbDisplay}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Strip zero-width and other invisible characters from a user-supplied string.
// Observed: CSV had an invisible character in the username that broke login.
function sanitizeInvisible(s) {
    if (!s) return s;
    return String(s)
        .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '') // zero-width / BOM / bidi
        .replace(/\u00A0/g, ' ')                                          // NBSP → space
        .trim();
}

// Resolve the next new page opened in the given browser context.
function waitForNewTab(context, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            context.off('targetcreated', onTarget);
            reject(new Error(`Timed out waiting for new tab after ${timeoutMs}ms`));
        }, timeoutMs);
        const onTarget = async (target) => {
            try {
                if (target.type() !== 'page') return;
                const newPage = await target.page();
                if (!newPage) return;
                clearTimeout(timer);
                context.off('targetcreated', onTarget);
                await new Promise(r => setTimeout(r, 500));
                resolve(newPage);
            } catch (e) {
                clearTimeout(timer);
                context.off('targetcreated', onTarget);
                reject(e);
            }
        };
        context.on('targetcreated', onTarget);
    });
}

// Wait for a new PDF file to appear + stabilize in the download folder.
async function waitForNewPdf(downloadPath, existing, options = {}) {
    const { timeoutMs = 60000, checkIntervalMs = 500, stabilityThresholdMs = 2000 } = options;
    const deadline = Date.now() + timeoutMs;
    let candidate = null;
    let lastSize = null;
    let lastSizeTime = null;

    while (Date.now() < deadline) {
        const files = await fs.readdir(downloadPath).catch(() => []);
        const newPdf = files.find(f => /\.pdf$/i.test(f) && !existing.has(f));
        if (newPdf) {
            const full = path.join(downloadPath, newPdf);
            const stat = await fs.stat(full).catch(() => null);
            if (!stat || stat.size === 0) { await sleep(checkIntervalMs); continue; }
            if (candidate !== newPdf) {
                candidate = newPdf; lastSize = stat.size; lastSizeTime = Date.now();
            } else if (stat.size !== lastSize) {
                lastSize = stat.size; lastSizeTime = Date.now();
            } else if (Date.now() - lastSizeTime >= stabilityThresholdMs) {
                return newPdf;
            }
        }
        await sleep(checkIntervalMs);
    }
    throw new Error('Timed out waiting for a new PDF file to appear & stabilize');
}

function normalizeDate(str) {
    if (!str) return null;
    const s = String(str).trim();
    const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (slash) {
        const mm = slash[1].padStart(2, '0');
        const dd = slash[2].padStart(2, '0');
        let yyyy = slash[3];
        if (yyyy.length === 2) yyyy = (parseInt(yyyy, 10) >= 70 ? '19' : '20') + yyyy;
        return `${yyyy}${mm}${dd}`;
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}${mm}${dd}`;
    }
    return null;
}

function todayYYYYMMDD() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}${mm}${dd}`;
}

main();
