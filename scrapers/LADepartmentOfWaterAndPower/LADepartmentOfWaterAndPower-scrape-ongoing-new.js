require("dotenv").config()
const debug = require('debug')('ep-scraper:ladepartmentofwaterandpower');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");
const { formatDateToYYYYMMDD } = require("../../helpers/dateHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9,
    defaultTimeout: 60 * 1000,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
};

const loginDetails = {
    loginUrl: 'https://myaccount.ladwp.com/ladwp/faces/AccountSummary',
    usernameSelector: 'input[name="userid"]',
    passwordSelector: 'input[name="password"]',
    loginButtonSelector: 'input[title="Click here to log in"]',
    loginSuccessSelector: 'a[title="Account Summary"]',
    badCredentialsSelector: 'td div[style*="color: #f00"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

// Selectors discovered by live inspection of the LADWP portal
const SELECTORS = {
    // Account list page: each account row link
    accountListItem:        'a.pymtHis.removePadding.af_commandImageLink',
    // Account Summary detail page: the real/normalized account number shown
    accountSummaryNum:      'span.accountsummaryscanAccountnum',
    // Left sidebar: "View Bill" link (opens the ViewBill page containing the
    // PDF iframe). LADWP renamed the inline "View Bill Details" link some time
    // after Apr 2026; the left-nav link is the stable trigger.
    viewBillDetails:        'a.cbLeft.af_commandLink[title="View Bill"]',
    // View Bill page: the inline PDF iframe
    pdfIframe:              'iframe[src*="getbillpdf"]',
    // Left sidebar: "Account Summary" link (returns to the account list)
    accountSummarySidebar:  'a[title="Account Summary"]',
    // Recaptcha OK button that sometimes appears on the account listing
    recaptchaSubmit:        '.af_commandImageLink [src*="images/ok.png"]',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ---------------------------------------------------------------------------
// Login overide – solves recaptcha before submitting
// ---------------------------------------------------------------------------
async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving recaptcha...");
        await this.page.solveRecaptchas();
        this.__debug("Solving recaptcha... OK");
    }
    await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'networkidle0' }),
        this.elementClickUsingEvaluate(loginButtonSelector),
    ]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalise an account number for matching: strip whitespace, dashes, and
 * lower-case.  Handles both "474 798 0000" (CSV) and "4747980000" (UI).
 */
function normalizeAcctNum(acct) {
    return (acct || '').replace(/[\s\-]/g, '').toLowerCase();
}

/**
 * Navigate back to the account list by clicking "Account Summary" in the
 * left sidebar, then wait until the account list is visible again.
 */
async function navigateBackToList(page, username, displayAcctNum) {
    debug(`[${username}][${displayAcctNum}]: Clicking "Account Summary" sidebar → returning to account list`);
    await page.evaluate((sel) => {
        const link = document.querySelector(sel);
        if (link) link.click();
    }, SELECTORS.accountSummarySidebar);

    try {
        await page.waitForSelector(SELECTORS.accountListItem, { timeout: 30000 });
        debug(`[${username}][${displayAcctNum}]: Back at account list ✓`);
    } catch (_) {
        // Sidebar click may have navigated elsewhere; hard-navigate to the list URL
        debug(`[${username}][${displayAcctNum}]: Sidebar nav timed out, falling back to direct URL`);
        await page.goto(loginDetails.loginUrl, { waitUntil: 'load' });
        await page.waitForSelector(SELECTORS.accountListItem, { timeout: 30000 });
    }
}

// ---------------------------------------------------------------------------
// Core scraping logic
// ---------------------------------------------------------------------------

/**
 * Scrape one specific account.
 * Assumes the caller has already ensured the account list is visible.
 *
 * Flow:
 *  1. Click account number in the list
 *  2. Read account number & due date from the Account Summary detail page
 *  3. Click "View Bill Details"
 *  4. Capture the PDF from the getbillpdf iframe response
 *  5. Save the PDF
 *  6. Click "Account Summary" sidebar → return to account list
 */
async function scrapeAccount(page, displayAcctNum, username) {
    debug(`[${username}][${displayAcctNum}]: ── Step 1: clicking account in list`);

    // ── Step 1: Click the account link in the list ──────────────────────────
    const clicked = await page.evaluate((acctNum) => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(a => a.textContent?.trim() === acctNum);
        if (link) { link.click(); return true; }
        return false;
    }, displayAcctNum);

    if (!clicked) {
        debug(`[${username}][${displayAcctNum}]: Account link not found in list, skipping`);
        return;
    }

    // ── Step 2: Wait for the Account Summary detail page ────────────────────
    // Wait until the account number span appears (confirms ADF loaded the detail)
    try {
        await page.waitForSelector(SELECTORS.accountSummaryNum, { timeout: 30000 });
    } catch (_) {
        debug(`[${username}][${displayAcctNum}]: Account Summary detail page did not load, skipping`);
        await navigateBackToList(page, username, displayAcctNum);
        return;
    }

    // Check if "View Bill Details" is present (no current bill → skip)
    const hasViewBillDetails = !!(await page.$(SELECTORS.viewBillDetails));
    if (!hasViewBillDetails) {
        debug(`[${username}][${displayAcctNum}]: No "View Bill Details" link – no current bill, skipping`);
        await navigateBackToList(page, username, displayAcctNum);
        return;
    }

    // Read the canonical account number and due date from the detail page
    const pageInfo = await page.evaluate(() => {
        const acctNumEl = document.querySelector('span.accountsummaryscanAccountnum');
        const acctNum = acctNumEl ? acctNumEl.textContent?.trim() : null;

        // Due Date value immediately follows the "Due Date:" label span
        const spans = Array.from(document.querySelectorAll('span.requestMsgOutputText'));
        const labelIdx = spans.findIndex(s => s.textContent?.trim() === 'Due Date:');
        const dueDate = labelIdx !== -1 ? (spans[labelIdx + 1]?.textContent?.trim() || null) : null;

        return { acctNum, dueDate };
    });

    const accountNumber = pageInfo.acctNum || displayAcctNum;
    const billDate = pageInfo.dueDate
        ? formatDateToYYYYMMDD(pageInfo.dueDate)
        : formatDateToYYYYMMDD(new Date());
    const billFileName = `${vendor}_${accountNumber}_${billDate}.pdf`;

    debug(`[${username}][${displayAcctNum}]: account=${accountNumber} dueDate=${pageInfo.dueDate} → ${billFileName}`);

    // ── Step 3: Click "View Bill" (left sidebar) ──────────────────────────────
    debug(`[${username}][${displayAcctNum}]: ── Step 3: clicking "View Bill"`);
    await page.evaluate((sel) => {
        document.querySelector(sel)?.click();
    }, SELECTORS.viewBillDetails);

    // ── Step 4: Wait for the PDF iframe, then stream the PDF via Node ────────
    // We bypass Chrome's PDF viewer (which would otherwise replace the response
    // body with its wrapper HTML — `chrome-extension://…/pdf_embedder.css`) by
    // pulling the iframe.src and streaming it ourselves through Node's HTTP
    // stack with the page's cookies. See helpers/browserHelper.js.
    debug(`[${username}][${displayAcctNum}]: ── Step 4: waiting for PDF iframe`);
    let pdfUrl;
    try {
        await page.waitForSelector(SELECTORS.pdfIframe, { timeout: 60000 });
        pdfUrl = await page.$eval(SELECTORS.pdfIframe, el => el.src);
    } catch (err) {
        debug(`[${username}][${displayAcctNum}]: PDF iframe did not appear: ${err.message}`);
        await navigateBackToList(page, username, displayAcctNum);
        return;
    }

    try {
        await browserHelper.downloadUrlToFile(pdfUrl, billFileName);
        debug(`[${username}][${displayAcctNum}]: ✓ Saved ${billFileName}`);
    } catch (err) {
        debug(`[${username}][${displayAcctNum}]: PDF download failed: ${err.message}`);
        await navigateBackToList(page, username, displayAcctNum);
        return;
    }

    // ── Step 5: Click "Account Summary" sidebar → return to account list ──────
    await navigateBackToList(page, username, displayAcctNum);
}

// ---------------------------------------------------------------------------
// Per-login scrape orchestration
// ---------------------------------------------------------------------------

async function scrapeLogin(page, account) {
    const username = account.online_access_username;

    // Rate-limit guard
    const rateLimited = await browserHelper.getElementByTextContent(
        "has reached too many sessions.", 'td td td td'
    );
    if (rateLimited) {
        debug(`[${username}]: Rate limited – skipping this login`);
        return;
    }

    // Handle recaptcha that occasionally appears on the account listing page
    if (await page.$(SELECTORS.recaptchaSubmit)) {
        debug(`[${username}]: Recaptcha detected on account list, solving...`);
        await page.solveRecaptchas();
        await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.recaptchaSubmit);
        await randomSleepDuration(debug, 2, 4);
    }

    // Wait for the account list to be ready
    await page.waitForSelector(SELECTORS.accountListItem, { timeout: 60000 });

    // Collect every account number currently displayed in the list
    const uiAccountNumbers = await page.evaluate((sel) =>
        Array.from(document.querySelectorAll(sel))
            .map(el => el.textContent?.trim())
            .filter(Boolean),
        SELECTORS.accountListItem
    );

    debug(`[${username}]: UI accounts (${uiAccountNumbers.length}): ${JSON.stringify(uiAccountNumbers)}`);
    debug(`[${username}]: CSV acct_nums: ${JSON.stringify(account.acct_nums)}`);

    // Filter the UI list to only those accounts we need to scrape
    const targetAccounts = uiAccountNumbers.filter(uiAcct =>
        account.acct_nums.some(csvAcct => normalizeAcctNum(csvAcct) === normalizeAcctNum(uiAcct))
    );

    debug(`[${username}]: Accounts to scrape: ${JSON.stringify(targetAccounts)}`);

    if (targetAccounts.length === 0) {
        debug(`[${username}]: No matching accounts found in UI for this login`);
        return;
    }

    for (let i = 0; i < targetAccounts.length; i++) {
        const displayAcctNum = targetAccounts[i];
        debug(`[${username}]: ═══ Account ${i + 1}/${targetAccounts.length}: ${displayAcctNum} ═══`);

        try {
            // Confirm the account list is visible before each iteration
            await page.waitForSelector(SELECTORS.accountListItem, { timeout: 30000 });
            await scrapeAccount(page, displayAcctNum, username);
        } catch (err) {
            debug(`[${username}][${displayAcctNum}]: Unhandled error: ${err.message}`);
            // Recovery: hard-navigate back to the account list
            try {
                debug(`[${username}][${displayAcctNum}]: Recovering – navigating to list URL`);
                await page.goto(loginDetails.loginUrl, { waitUntil: 'load' });
                await page.waitForSelector(SELECTORS.accountListItem, { timeout: 30000 });
            } catch (recoveryErr) {
                debug(`[${username}]: Recovery failed: ${recoveryErr.message}`);
                throw recoveryErr; // bubble up so the login loop catches it
            }
        }

        await randomSleepDuration(debug, 2, 5);
    }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise;

    const { uniqueAccounts } = await getAccounts(452, {dateThreshold: 30});

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9,
            online_access_username: account.online_access_username,
        };
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\n\nSTART ═══════════ ${vendor} | ${account.online_access_username} ═══════════`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeLogin(browserHelper.page, account);
        } catch (err) {
            debug(`Error scraping login (${account.online_access_username}):`, err);
            await savePuppeteerError(baseError, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END   ═══════════ ${vendor} | ${account.online_access_username} ═══════════\n`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

main();
