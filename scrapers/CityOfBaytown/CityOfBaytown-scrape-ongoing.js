require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofbaytown');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 1512
const UTILITY_COMPANY_ID = 1512;

// ─── Verified via Chrome inspection on 2026-04-07 ────────────────────────────
//
// Site: Tyler Technologies Munis Self-Service (ASP.NET WebForms)
//       https://selfservice.baytown.org/css
//
// Login: Tyler Portico OAuth (identity.tylerportico.com)
//   Step 1 — Email:    input#identifier  →  button[type="submit"] "Next"
//   Step 2 — Method:   button[aria-label="Select Password."]
//   Step 3 — Password: input[name="credentials.passcode"]  →  button[type="submit"] "Verify"
//   Redirects to:      selfservice.baytown.org/css/citizens/default.aspx
//
// Per-account flow (after login):
//   1. Click "Utility Billing" sidebar link → /css/citizens/UtilityBilling/Default.aspx
//   2. Click "Accounts" sidebar link → /css/citizens/UtilityBilling/AccountBrowse.aspx
//   3. In AccountBrowseGrid, click "Manage Bills" (SearchLink) for the target account
//   4. Lands on ViewPayBills.aspx → "Manage Bills" with Outstanding Bills grid
//   5. If no outstanding bills, navigate to ?showpast=true
//   6. Click "Bill Details" (BillDetailsButton) on the most recent bill
//   7. Lands on BillDetails.aspx — read BillDateLabel for the bill date
//   8. Click "View bill image" (UBDocumentLink) → opens /css/DocumentViewer.ashx in new tab
//   9. Intercept the popup URL via window.open override, fetch the PDF, save to disk

const BASE_URL = "https://selfservice.baytown.org/css";
const LOGIN_URL = `${BASE_URL}/login.aspx`;
const UTILITY_BILLING_URL = `${BASE_URL}/citizens/UtilityBilling/Default.aspx`;
const ACCOUNTS_URL = `${BASE_URL}/citizens/UtilityBilling/AccountBrowse.aspx`;
const EXCLUDED_ACCOUNT_NUMBERS = "192110179";

// ─── Selectors ───────────────────────────────────────────────────────────────

const SELECTORS = {
    // Tyler Portico Login — Step 1 (Email)
    emailInput:             'input#identifier',
    nextButton:             'button[type="submit"]',

    // Tyler Portico Login — Step 2 (Security method)
    selectPasswordButton:   'button[aria-label="Select Password."]',

    // Tyler Portico Login — Step 3 (Password)
    passwordInput:          'input[name="credentials.passcode"]',
    verifyButton:           'button[type="submit"]',

    // Post-login dashboard
    dashboardHeading:       'h1, h2, .heading',

    // Left sidebar navigation
    utilityBillingLink:     'a[href*="UtilityBilling/Default.aspx"]',
    accountsLink:           'a[href*="AccountBrowse.aspx"]',

    // Accounts page (AccountBrowse.aspx)
    accountsGrid:           'table[id*="AccountBrowseGrid"]',
    manageBillsLink:        'a[id*="SearchLink"]',

    // Manage Bills page (ViewPayBills.aspx)
    outstandingGrid:        'table[id*="OutstandingBillsGrid"]',
    showPastBillsLink:      'a[href*="showpast=true"]',
    pastBillsGrid:          'table[id*="PastBillsGrid"]',

    // Bill Detail links (in both outstanding and past grids)
    outstandingDetailsLink: 'a[id*="OutstandingDetailsButton"], a[id*="OutstandingBillsGrid"] a[id*="BillDetailsButton"]',
    pastDetailsLink:        'a[id*="PastBillsGrid"] a[id*="BillDetailsButton"]',

    // Bill Details page (BillDetails.aspx)
    billDateLabel:          'span[id*="BillDateLabel"]',
    billNumberLabel:        'span[id*="BillNumberLabel"]',
    viewBillImageLink:      'a[id*="UBDocumentLink"]',
    manageBillsNav:         'a[href="ViewPayBills.aspx"]',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 10,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Found ${uniqueAccounts.length} unique logins, ${acctNums.length} account numbers`);

    for (const account of uniqueAccounts) {
        debug(`\n\nSTART: ===== ${vendor} | ${account.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 10,
            online_access_username: account.online_access_username,
        };

        try {
            const page = await browserHelper.getPage();
            await page.setUserAgent(browserHelper.getUserAgentForUsername(account.online_access_username));

            await login(page, account);
            await randomSleepDuration(debug);

            // Navigate: Utility Billing → Accounts
            await navigateToAccounts(page);
            await randomSleepDuration(debug);

            // Scrape each account number for this login
            await scrapeAllAccounts(page, account);

        } catch (err) {
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
            debug(`Error scraping login (${account.online_access_username}):`, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${account.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Tyler Portico OAuth Login ───────────────────────────────────────────────
//
// Three-step flow:
//   1. Enter email → click Next
//   2. Select "Password" as security method
//   3. Enter password → click Verify
//   4. Wait for redirect back to selfservice.baytown.org

async function login(page, account) {
    debug(`[login] Navigating to ${LOGIN_URL}`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 90000 });

    // Step 1: Email
    debug('[login] Waiting for email input...');
    await page.waitForSelector(SELECTORS.emailInput, { visible: true, timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);
    await page.type(SELECTORS.emailInput, account.online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    // Click "Next"
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
        page.evaluate(() => document.querySelector('button[type="submit"]')?.click()),
    ]);
    await sleep(3000);

    // Step 2: Security method — select "Password"
    // Sometimes this step is skipped if the session remembers the preference.
    const hasSecurityMethodPage = await page.evaluate(
        () => !!document.querySelector('button[aria-label="Select Password."]')
    );
    if (hasSecurityMethodPage) {
        debug('[login] Security method page detected — selecting Password');
        await page.evaluate(() => document.querySelector('button[aria-label="Select Password."]')?.click());
        await sleep(3000);
    }

    // Step 3: Password
    debug('[login] Waiting for password input...');
    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);
    await page.type(SELECTORS.passwordInput, account.online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    // Click "Verify"
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }),
        page.evaluate(() => document.querySelector('button[type="submit"]')?.click()),
    ]);

    // Verify we landed on the self-service portal
    await page.waitForFunction(
        () => window.location.hostname === 'selfservice.baytown.org',
        { timeout: 60000 }
    );
    debug(`[login] Successfully logged in as ${account.online_access_username}`);
}

// ─── Navigate to Accounts page ───────────────────────────────────────────────

async function navigateToAccounts(page) {
    // Click "Utility Billing" in sidebar
    debug('[nav] Clicking Utility Billing...');
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.utilityBillingLink),
    ]);
    await randomSleepDuration(debug, 1, 2);

    // Click "Accounts" in sidebar
    debug('[nav] Clicking Accounts...');
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.accountsLink),
    ]);
    await page.waitForSelector(SELECTORS.accountsGrid, { timeout: 30000 });
    debug('[nav] On Accounts page');
}

// ─── Scrape all accounts for this login ──────────────────────────────────────

async function scrapeAllAccounts(page, loginAccount) {
    // Build a map of account numbers to their "Manage Bills" link IDs
    const accountLinks = await page.evaluate((gridSel) => {
        const grid = document.querySelector(gridSel);
        if (!grid) return [];
        const rows = grid.querySelectorAll('tr');
        const results = [];
        for (let i = 1; i < rows.length; i++) {
            const link = rows[i].querySelector('a[id*="SearchLink"]');
            const acctLink = rows[i].querySelector('a[id*="AccountDetailsLink"]');
            if (!link) continue;
            const acctMatch = (acctLink?.textContent || '').match(/(\d{6,})/);
            results.push({
                acctNum: acctMatch ? acctMatch[1] : null,
                linkId: link.id,
            });
        }
        return results;
    }, SELECTORS.accountsGrid);

    debug(`[accounts] Found ${accountLinks.length} accounts on page`);

    // Filter to only accounts that need scraping
    let targetAccts = loginAccount.acct_nums || [];
    targetAccts = targetAccts.filter(acc => !EXCLUDED_ACCOUNT_NUMBERS.includes(acc))
    const linksToScrape = targetAccts.length > 0
        ? accountLinks.filter(a => targetAccts.includes(a.acctNum))
        : accountLinks;

    debug(`[accounts] Will scrape ${linksToScrape.length} accounts: ${linksToScrape.map(a => a.acctNum).join(', ')}`);

    for (const acctInfo of linksToScrape) {
        const acctNum = acctInfo.acctNum;
        debug(`\n[${acctNum}] Starting scrape...`);

        try {
            // Make sure we're on the Accounts page
            const currentUrl = page.url();
            if (!currentUrl.includes('AccountBrowse.aspx')) {
                debug(`[${acctNum}] Navigating back to Accounts page...`);
                await page.goto(ACCOUNTS_URL, { waitUntil: 'networkidle2', timeout: 60000 });
                await page.waitForSelector(SELECTORS.accountsGrid, { timeout: 30000 });
                await randomSleepDuration(debug, 1, 2);
            }

            await scrapeAccount(page, acctNum, acctInfo.linkId);
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({
                online_access_username: loginAccount.online_access_username,
                acct_num: acctNum,
            }, err);
        }

        await randomSleepDuration(debug, 2, 4);

        // Navigate back to accounts page for next account
        debug(`[${acctNum}] Navigating back to Accounts page...`);
        await page.goto(ACCOUNTS_URL, { waitUntil: 'networkidle2', timeout: 60000 });
        await page.waitForSelector(SELECTORS.accountsGrid, { timeout: 30000 });
        await randomSleepDuration(debug, 1, 2);
    }
}

// ─── Scrape a single account ─────────────────────────────────────────────────

async function scrapeAccount(page, acctNum, manageBillsLinkId) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Click "Manage Bills" for this account (ASP.NET postback)
    debug(`[${acctNum}] Clicking Manage Bills...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((id) => document.getElementById(id)?.click(), manageBillsLinkId),
    ]);
    await randomSleepDuration(debug, 1, 2);

    // Check for outstanding bills first
    // When empty, the grid has a single row with "There are no outstanding bills" message.
    // When populated, it has a header row + data rows with BillDetailsButton links.
    const hasOutstandingBills = await page.evaluate((sel) => {
        const grid = document.querySelector(sel);
        if (!grid) return false;
        return !!grid.querySelector('a[id*="DetailsButton"], a[id*="BillDetailsButton"]');
    }, SELECTORS.outstandingGrid);

    let billDate = null;
    let billDetailsLinkId = null;

    if (hasOutstandingBills) {
        debug(`[${acctNum}] Found outstanding bills`);
        // Get bill date and details link from first outstanding bill row
        const billInfo = await page.evaluate((gridSel) => {
            const grid = document.querySelector(gridSel);
            const rows = grid.querySelectorAll('tr');
            for (let i = 1; i < rows.length; i++) {
                const cells = rows[i].querySelectorAll('td');
                const detailLink = rows[i].querySelector('a[id*="DetailsButton"], a[id*="BillDetailsButton"]');
                if (detailLink && cells.length >= 3) {
                    // Bill Date is typically in column index 2 for outstanding bills
                    const dateText = cells[2]?.textContent?.trim();
                    if (dateText && dateText.match(/\d+\/\d+\/\d+/)) {
                        return { billDate: dateText, linkId: detailLink.id };
                    }
                }
            }
            return null;
        }, SELECTORS.outstandingGrid);

        if (billInfo) {
            billDate = billInfo.billDate;
            billDetailsLinkId = billInfo.linkId;
        }
    }

    // If no outstanding bills or couldn't find one, show past bills
    if (!billDetailsLinkId) {
        debug(`[${acctNum}] No outstanding bills — showing past bills...`);
        const showPastExists = await page.evaluate(
            (sel) => !!document.querySelector(sel),
            SELECTORS.showPastBillsLink
        );

        if (!showPastExists) {
            debug(`[${acctNum}] No "Show Past Bills" link found — skipping`);
            return;
        }

        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.showPastBillsLink),
        ]);
        await page.waitForSelector(SELECTORS.pastBillsGrid, { timeout: 30000 });
        await randomSleepDuration(debug, 1, 2);

        // Get the most recent past bill (first data row)
        const pastBillInfo = await page.evaluate((gridSel) => {
            const grid = document.querySelector(gridSel);
            if (!grid) return null;
            const rows = grid.querySelectorAll('tr');
            for (let i = 1; i < rows.length; i++) {
                const cells = rows[i].querySelectorAll('td');
                const detailLink = rows[i].querySelector('a[id*="BillDetailsButton"]');
                if (detailLink && cells.length >= 2) {
                    // Past Bills columns: Bill, Bill Date, Post Date, Total Paid, Details, Type
                    const dateText = cells[1]?.textContent?.trim();
                    if (dateText && dateText.match(/\d+\/\d+\/\d+/)) {
                        return { billDate: dateText, linkId: detailLink.id };
                    }
                }
            }
            return null;
        }, SELECTORS.pastBillsGrid);

        if (!pastBillInfo) {
            debug(`[${acctNum}] No past bills found — skipping`);
            return;
        }

        billDate = pastBillInfo.billDate;
        billDetailsLinkId = pastBillInfo.linkId;
    }

    debug(`[${acctNum}] Most recent bill date: ${billDate}`);

    // Click "Bill Details"
    debug(`[${acctNum}] Clicking Bill Details (${billDetailsLinkId})...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((id) => document.getElementById(id)?.click(), billDetailsLinkId),
    ]);
    await page.waitForSelector(SELECTORS.billDateLabel, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Read bill date from the Bill Detail page (more reliable)
    const pageBillDate = await page.$eval(SELECTORS.billDateLabel, el => el.textContent.trim());
    if (pageBillDate) {
        billDate = pageBillDate;
        debug(`[${acctNum}] Bill date from detail page: ${billDate}`);
    }

    // Format the date and build the filename
    const formattedDate = formatDate(billDate);
    const billFileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;

    // Download the bill PDF via "View bill image"
    debug(`[${acctNum}] Downloading bill PDF...`);
    await downloadBillPdf(page, acctNum, billFileName);
}

// ─── Download bill PDF ───────────────────────────────────────────────────────
//
// "View bill image" (UBDocumentLink) calls window.open() with a URL to
// /css/DocumentViewer.ashx?... which serves the PDF inline.
//
// Strategy: Override window.open to capture the URL, then fetch the PDF
// in-page using that URL (session cookies are included automatically),
// and write the binary content to disk.

async function downloadBillPdf(page, acctNum, billFileName) {
    // Override window.open to capture the URL instead of opening a new tab
    const pdfUrl = await page.evaluate((linkSel) => {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('window.open capture timed out')), 10000);

            const origOpen = window.open;
            window.open = function(url) {
                clearTimeout(timeout);
                window.open = origOpen;
                resolve(url);
                return null; // prevent actual popup
            };

            const link = document.querySelector(linkSel);
            if (!link) {
                clearTimeout(timeout);
                reject(new Error('View bill image link not found'));
                return;
            }
            link.click();
        });
    }, SELECTORS.viewBillImageLink);

    if (!pdfUrl) {
        debug(`[${acctNum}] No PDF URL captured — skipping`);
        return;
    }

    debug(`[${acctNum}] PDF URL captured: ${pdfUrl.split('?')[0]}`);

    // Fetch the PDF content in-page (session cookies included)
    const base64 = await page.evaluate(async (url) => {
        const res = await fetch(url);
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
        debug(`[${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    const filePath = path.join(browserHelper.__downloadPath, billFileName);
    await fs.writeFile(filePath, buffer);
    debug(`[${acctNum}] Saved: ${billFileName} (${buffer.length} bytes)`);
}

// ─── Format date from M/D/YYYY to YYYYMMDD ──────────────────────────────────

function formatDate(dateStr) {
    const match = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!match) return dateStr.replace(/\//g, '');
    const [, month, day, year] = match;
    return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
}

main();
