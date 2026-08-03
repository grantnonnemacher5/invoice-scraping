require("dotenv").config()
const debug = require('debug')('ep-scraper:nationalgrid');
const { random } = require("lodash");
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    getAccounts,
    getFileNamesMatchingRegex
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-03-30 ────────────────────────────
//
// Site: accountmanager.nationalgrid.com — React SPA backed by Azure AD B2C auth
//
// Login flow (two-stage):
//   1. page.goto('https://accountmanager.nationalgrid.com/mybusinessaccount')
//      In a fresh session (no auth cookies), the React SPA detects no active
//      session and renders the INACTIVE-SESSION page at:
//        https://accountmanager.nationalgrid.com/mybusinessaccount/inactive-session
//      "Your security is important to us. You've been logged out due to inactivity."
//      Two buttons: "Go to Homepage" | "Log In"
//
//   2. Click "Log In" (found by text — no stable id/data-testid on this page).
//      This triggers MSAL.js to build an OAuth2 authorization URL and navigate to:
//        https://login.nationalgrid.com/.../oauth2/v2.0/authorize?...&region=masselec&customer_type=business
//
//   3. B2C login page renders:
//        Email:    #signInName
//        Password: #password
//        Submit:   #interceptButton  (class: "-primary sign-in")
//
//   4. After successful login, redirects back to:
//        https://accountmanager.nationalgrid.com/mybusinessaccount/accounts
//      Success indicator: [data-testid="header-select-menu"] (company name in nav)
//
//   NOTE: The nationalgridus.com homepage region-selector modal (Massachusetts /
//   New York → Electric / Gas → Home / Business) is on the MARKETING site only.
//   We bypass it entirely by going directly to accountmanager.nationalgrid.com.
//   The inactive-session "Log In" button carries the necessary region params.
//
// Account selection:
//   Accounts page: https://accountmanager.nationalgrid.com/mybusinessaccount/accounts
//   1. Type stripped account number (digits only) into input[placeholder*="Search"]
//      using native setter + events (React-controlled input).
//   2. Wait ~2s for SPA to filter results (no navigation, just a re-render).
//   3. Grab bill date by scanning all [role="cell"]s in the matching [role="row"]
//      for one whose text matches /^\w{3}\s+\d{1,2},\s+\d{4}$/ (e.g. "Feb 20, 2026").
//      Column index varies by account type (MA/NY), so regex scan is more robust.
//   4. Click a[href*="/mybusinessaccount/accounts/{strippedNum}"] via evaluate.
//
// Bill download:
//   Account page: /mybusinessaccount/accounts/{strippedNum}/current
//   1. Wait for button[data-testid="icon-button"] (the Download button — only one
//      on the page with this test-id).
//   2. Click it → blob anchor download, attribute: "NG_Bill_{num}_{YYYY}/{MM}/{DD}"
//      (Chrome sanitizes "/" → filename variant, MIME-type may append ".pdf")
//   3. Match with /^NG_Bill_/ regex, rename to NationalGrid_{acctNum}_{YYYYMMDD}.pdf
// ─────────────────────────────────────────────────────────────────────────────

const UTILITY_COMPANY_ID = 22;
const ACCOUNT_MANAGER_URL = 'https://accountmanager.nationalgrid.com/mybusinessaccount';
const ACCOUNTS_URL = `${ACCOUNT_MANAGER_URL}/accounts`;

const MONTH_MAP = {
    Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
    Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __waitForSelectorVisible: undefined,
    __postSubmitWaitOptions: 60 * 1000,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: UTILITY_COMPANY_ID,
    headless: false,
    args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
};

// Downloaded file starts with "NG_Bill_" (Chromium sanitizes "/" in the
// download attribute value; waitUntilFilesExist already ignores .crdownload)
const downloadedFileRegex = new RegExp(/^NG_Bill_/);

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function clickMassButtonIfExists(page) {
    try {
        // Wait for the button with data-testid="ma-button" (if it exists)
        const button = await page.waitForSelector('button[data-testid="ma-button"]', {
            timeout: 3000,  // Short timeout to avoid long waits if not present
            visible: true
        }).catch(() => null);

        if (button) {
            console.log('Mass button found, clicking...');
            await button.click();
            console.log('Mass button clicked successfully.');
            return true;
        } else {
            console.log('Mass button not found.');
            return false;
        }
    } catch (error) {
        console.error('Error while attempting to click mass button:', error.message);
        return false;
    }
}
// ─── Return to the /accounts list cleanly ────────────────────────────────────
//
// Observed bug: after the first account on a login is processed (which involves
// navigating to the account-detail page and triggering a bill download), a
// plain `page.goto(ACCOUNTS_URL)` back to the list leaves the SPA stuck —
// the <input placeholder="Search ..."> never re-mounts, and every subsequent
// account on the login times out with:
//     Waiting for selector `input[placeholder*="Search"]` failed: 30000ms exceeded
// The first account always succeeds; the second, third, … all fail. This has
// been reproduced on at least three logins (accounting@groomenergy.com,
// sara.dailey@energyprint.com), so it's a reliable SPA-state issue, not a
// flake.
//
// Workarounds tried on this code path previously (goto + networkidle0 + wait)
// did not clear the stuck state — the SPA's in-memory state survives the goto
// because the browser treats same-origin navigations as a soft route change.
// Bouncing through about:blank forces Chrome to actually tear down the SPA
// (new document, fresh JS context) before we re-enter it. Empirically this is
// the reliable reset.
//
// Also switched from networkidle0 to domcontentloaded because the SPA keeps
// long-lived connections open (auth refresh / telemetry) that make networkidle
// unreliable — the subsequent explicit waitForSelector is what actually gates
// readiness, so we don't need networkidle in the goto itself.
async function returnToAccountsList(page) {
    await page.goto('about:blank');
    await page.goto(ACCOUNTS_URL, { waitUntil: 'domcontentloaded' });

    try {
        await page.waitForSelector('input[placeholder*="Search"]', { visible: true, timeout: 60000 });
    } catch (err) {
        // Capture page state so we can diagnose the next failure. (savePuppeteerError
        // is currently a no-op, so these debug lines are our only breadcrumb.)
        const diag = await page.evaluate(() => ({
            url: location.href,
            title: document.title,
            bodyTextSnippet: (document.body && document.body.innerText || '').slice(0, 400),
            inputPlaceholders: Array.from(document.querySelectorAll('input'))
                .map(i => i.placeholder).filter(Boolean),
        })).catch(() => null);
        debug(`[returnToAccountsList] Search input never appeared. Diagnostic: ${JSON.stringify(diag)}`);
        throw err;
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, { dateThreshold: 30 });

    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: UTILITY_COMPANY_ID,
            online_access_username: account.online_access_username
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${account.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();

            await page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });
            await performLogin(page, account.online_access_username, account.online_access_password);
            await scrapeLogin(page, account.acct_nums);
        } catch (err) {
            debug("Error scraping login:", account.online_access_username, err);
            await savePuppeteerError(baseError, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${account.online_access_username} =====`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Custom login — handles region modal + inactive-session interstitial ────────
//
// In a fresh Puppeteer incognito context (no cookies), navigating directly to
// accountmanager.nationalgrid.com redirects to nationalgridus.com showing the
// "Select Your Region" modal. The modal has three dynamically-injected levels:
//
//   Level 1 (present on load):  button.card.-type-region  → Massachusetts | New York
//   Level 2 (injected after L1 click): button.card.-type-region → Electric | Gas
//   Level 3 (injected after L2 click): a.card.-type-region     → Home | Business
//
// Clicking "Business" (an <a> link) navigates to the MA-Business landing URL,
// which sets the masselec region cookie. After that, navigating to the account
// manager redirects to the B2C login form (login.nationalgrid.com #signInName).
//
// If a prior session expired, the account manager shows /inactive-session instead.
// In that case we click the "Log In" button to trigger the same B2C redirect.
async function performLogin(page, username, password) {
    debug(`[${username}] Starting login flow via nationalgridus.com...`);

    await page.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"
    );

    // ── Step 1: Visit nationalgridus.com to handle the region modal ──────────
    await page.goto('https://www.nationalgridus.com/Default.aspx', { waitUntil: 'networkidle0', timeout: 60000 });
    await randomSleepDuration(debug, 1, 2);

    const modalPresent = await page.evaluate(() =>
        !!document.querySelector('button.card.-type-region')
    );

    if (modalPresent) {
        debug(`[${username}] Region modal detected — selecting Massachusetts → Electric → Business`);

        // Level 1: Click Massachusetts
        await page.evaluate(() => {
            Array.from(document.querySelectorAll('button.card.-type-region'))
                .find(b => b.textContent.trim() === 'Massachusetts')?.click();
        });

        // Level 2 is injected dynamically — wait for Electric button to appear
        await page.waitForFunction(
            () => Array.from(document.querySelectorAll('button.card.-type-region'))
                      .some(b => b.textContent.trim() === 'Electric'),
            { timeout: 10000 }
        );
        await page.evaluate(() => {
            Array.from(document.querySelectorAll('button.card.-type-region'))
                .find(b => b.textContent.trim() === 'Electric')?.click();
        });

        // Level 3 is injected dynamically — wait for Business link (<a>) to appear
        await page.waitForFunction(
            () => Array.from(document.querySelectorAll('a.card.-type-region'))
                      .some(a => a.textContent.trim() === 'Business'),
            { timeout: 10000 }
        );

        // Clicking Business is an <a> navigation — sets the masselec region cookie
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }),
            page.evaluate(() => {
                Array.from(document.querySelectorAll('a.card.-type-region'))
                    .find(a => a.textContent.trim() === 'Business')?.click();
            })
        ]);
        debug(`[${username}] Region cookie set (Massachusetts Electric Business)`);
    } else {
        debug(`[${username}] No region modal — region cookie already set`);
    }

    // ── Step 2: Navigate to account manager (region cookie now in place) ──────
    await page.goto(ACCOUNT_MANAGER_URL, { waitUntil: 'networkidle0', timeout: 60000 });
    await randomSleepDuration(debug, 2, 3);

    // ── Step 3: Handle inactive-session page if a prior session expired ───────
    if (page.url().includes('inactive-session')) {
        debug(`[${username}] On inactive-session page — clicking Log In...`);
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 }),
            page.evaluate(() => {
                Array.from(document.querySelectorAll('button'))
                    .find(b => b.textContent.trim() === 'Log In')?.click();
            })
        ]);
        await randomSleepDuration(debug, 1, 2);
    }

    await randomSleepDuration(debug, 5,10)
    debug(`clicking massachusetts button if its present...`)
    await clickMassButtonIfExists(page);
    await randomSleepDuration(debug, 5,10)

    // ── Step 4: Fill B2C login form (login.nationalgrid.com) ─────────────────
    debug(`[${username}] Waiting for B2C login form...`);
    await page.waitForSelector('#signInName', { visible: true, timeout: 30000 });

    // B2C form is standard HTML — page.type() is reliable (no React event magic needed)
    await page.click('#signInName', { clickCount: 3 }); // clear any pre-filled value
    await page.type('#signInName', username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    await page.click('#password', { clickCount: 3 });
    await page.type('#password', password, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}] Submitting credentials...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 }),
        page.evaluate(() => document.getElementById('interceptButton').click())
    ]);
    await randomSleepDuration(debug, 2, 3);

    // Verify — company name badge appears in nav header after successful login
    await page.waitForSelector('[data-testid="header-select-menu"]', { timeout: 30000 });
    debug(`[${username}] Login successful`);
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, acctNums) {
    // Navigate to the accounts overview — the reliable entry point for all SPA routing
    await returnToAccountsList(page);

    for (const acctNum of acctNums) {
        debug(`[${acctNum}] Processing...`);
        try {
            await scrapeAccount(page, acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Parse "Feb 20, 2026" → "20260220" ────────────────────────────────────────
// Manual parse avoids UTC/local-timezone off-by-one from new Date().
function parseBillDate(dateStr) {
    const match = dateStr.trim().match(/^(\w{3})\s+(\d{1,2}),\s+(\d{4})$/);
    if (!match) return null;
    const [, mon, day, year] = match;
    const mm = MONTH_MAP[mon];
    if (!mm) return null;
    return `${year}${mm}${String(day).padStart(2, '0')}`;
}

// ─── Scrape a single account ───────────────────────────────────────────────────
async function scrapeAccount(page, acctNum) {
    await returnToAccountsList(page);
    const strippedNum = acctNum.replace(/[^\d]/g, '');
    debug(`[${acctNum}] Searching for account (stripped: "${strippedNum}")...`);

    // Return to accounts list between accounts. Done unconditionally — even if
    // page.url() already ends with /accounts, the SPA state can be dirty from
    // the previous iteration and the search input may not be mounted.
    // See the returnToAccountsList comment for the full SPA-stuck story.
    await returnToAccountsList(page);

    await randomSleepDuration(debug, 5,10)

    // Search for the account (digits only — the site filters on account number)
    await page.evaluate((searchText) => {
        const input = document.querySelector('input[placeholder*="Search"]');
        if (!input) return;
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, searchText);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    }, strippedNum);

    await randomSleepDuration(debug, 1.5, 2.5);

    // Read bill date from the matching row before navigating away.
    // Table uses div[role="row"] / div[role="cell"] — not standard <tr>/<td>.
    // Column order varies by account type (MA Elec vs NY Upstate/Metro/LI Business),
    // so instead of a hardcoded index we scan all cells for one matching the
    // "Mon DD, YYYY" date pattern. Dollar amounts and other text will never match.
    const billDateRaw = await page.evaluate((num) => {
        const link = document.querySelector(`a[href*="/mybusinessaccount/accounts/${num}"]`);
        if (!link) return null;
        const row = link.closest('[role="row"]');
        if (!row) return null;
        const cells = Array.from(row.querySelectorAll('[role="cell"]'));
        const datePattern = /^\w{3}\s+\d{1,2},\s+\d{4}$/;
        const dateCell = cells.find(c => datePattern.test(c.textContent.trim()));
        return dateCell ? dateCell.textContent.trim() : null;
    }, strippedNum);

    if (!billDateRaw) {
        debug(`[${acctNum}] Account not found in search results or no bill date — skipping`);
        return;
    }

    const invoiceDate = parseBillDate(billDateRaw);
    if (!invoiceDate) {
        debug(`[${acctNum}] Could not parse bill date "${billDateRaw}" — skipping`);
        return;
    }
    debug(`[${acctNum}] Bill date: ${billDateRaw} → ${invoiceDate}`);

    // Navigate to the account's current-bill page via client-side link click
    await page.evaluate((num) => {
        const link = document.querySelector(`a[href*="/mybusinessaccount/accounts/${num}"]`);
        if (link) link.click();
    }, strippedNum);

    // Wait for the current-bill page to finish rendering
    await page.waitForSelector('button[data-testid="icon-button"]', { timeout: 30000 });
    await randomSleepDuration(debug, 1.5, 2.5);

    // Clean up stale files, then trigger the download
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    debug(`[${acctNum}] Clicking Download button...`);
    await page.evaluate(() => {
        document.querySelector('button[data-testid="icon-button"]').click();
    });

    // Wait for the NG_Bill_* file to appear (waitUntilFilesExist skips .crdownload)
    await randomSleepDuration(debug, 3, 5);
    await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileRegex]);
    await randomSleepDuration(debug, 2, 3);

    // getFileNamesMatchingRegex returns an ARRAY of matches (files.filter(...)),
    // not a single filename. Pass the array straight through and path.join() will
    // throw: `The "path" argument must be of type string. Received an instance of Array`.
    // Coerce to the first match before handing it to the rename helper.
    const matchingFiles = await getFileNamesMatchingRegex(browserHelper.__downloadPath, downloadedFileRegex);
    const downloadedFileName = Array.isArray(matchingFiles) ? matchingFiles[0] : matchingFiles;
    const targetFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;

    if (downloadedFileName) {
        debug(`[${acctNum}] Renaming: "${downloadedFileName}" → "${targetFileName}"`);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, downloadedFileName);
    } else {
        debug(`[${acctNum}] WARNING: Downloaded file not found by regex`);
    }

    await randomSleepDuration(debug, 2, 3);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    debug(`[${acctNum}] Done`);
}

main();
