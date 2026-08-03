require("dotenv").config();
const debug = require('debug')('ep-scraper:tampaelectric');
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

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: Server-rendered MVC app at account.tecoenergy.com
// Shared portal for both Tampa Electric (ID 474) and TECO Peoples Gas (ID 66).
// Both utilities share the same login and account management interface.
//
// Login flow:
//   URL: https://account.tecoenergy.com
//   1. Fill username input (first input[type="text"] in the login form),
//          password input (input[type="password"])
//   2. Click "Log in" (button[type="submit"])
//   3. Success: lands on /Selection (Account Selection page) if multiple accounts,
//      or directly on / (Home Page) if single account.
//      "Log off" link visible on success.
//   NOTE: Both http://www.tampaelectric.com and https://account.tecoenergy.com
//         resolve to the same portal. All scraping uses account.tecoenergy.com.
//
// Account Selection page (/Selection):
//   - Table lists all accounts with columns: icon, Account Number, Address,
//     Amount Due, Due Date
//   - Each row has: role="button", data-pdsa-action="selection",
//     data-pdsa-val="{accountNumber}"
//   - Clicking a row sets hidden field SelectedId and submits form #selectionForm
//   - Search field: input[placeholder="Account Number/Partial Address"]
//   - Status filter dropdown: select with options Active/Inactive/All
//   - Pagination links at bottom (<<, <, page#, >, >>)
//
// Per-account flow:
//   1. Navigate to /Selection
//   2. Click table row with data-pdsa-val matching the account number
//   3. Lands on Home Page (/) showing Account Details, Current Bill, Bill History
//   4. Extract bill date from Current Bill section: "Bill Date: MM/DD/YYYY"
//   5. Extract invoice ID from first "View" link in Bill History table:
//      href="/InteractiveBill/ViewBill?caid={acctNum}&inid=ISU{invoiceId}"
//   6. Fetch PDF from: /ContractAccount/BillDownload?invoiceId=ISU{invoiceId}
//      (window.open URL used by the shadow-DOM download button)
//   7. Save as TampaElectric_{acctNum}_{YYYYMMDD}.pdf
//      or TECOPeoplesGas_{acctNum}_{YYYYMMDD}.pdf depending on utility
//   8. Navigate back to /Selection for next account
//
// Key details:
//   - The Interactive Bill page (/InteractiveBill/ViewBill) renders billing
//     details inside a <mic-wrapper> web component with nested shadow DOMs:
//       mic-wrapper → mic-billselector (contains date dropdown + download button)
//     The download button (#btn-download inside mic-billselector shadow root)
//     calls window.open("/ContractAccount/BillDownload?invoiceId=ISU{id}")
//   - However, we can bypass the Interactive Bill page entirely by extracting
//     the invoice ID from the Home Page's Bill History "View" links, then
//     fetching the download URL directly.
//   - The Selection page form uses data-pdsa-action="selection" on <tr> elements
//     with data-pdsa-val="{acctNum}" — clicking the row triggers form submission
//     via JavaScript event delegation.
//   - Security question answer: "Olive" (per instructions)
//   - Account numbers do NOT contain dashes for this utility

// Both Tampa Electric and TECO Peoples Gas share the same portal
const UTILITY_COMPANY_IDS = [474, 66]; // 474 = Tampa Electric, 66 = TECO Peoples Gas
const UTILITY_NAMES = { 474: 'TampaElectric', 66: 'TECOPeoplesGas' };

const BASE_URL = 'https://account.tecoenergy.com';
const LOGIN_URL = BASE_URL;
const SELECTION_URL = `${BASE_URL}/Selection`;

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    // Form id="LoginForm" with action="/Account/Login"
    // Username: input[name="Credentials.UserName"] id="UserName"
    // Password: input[name="Credentials.Password"] id="Credentials_Password"
    // Submit:   button[type="submit"] id="login-submit"
    usernameSelector: '#UserName',
    passwordSelector: '#Credentials_Password',
    loginButtonSelector: '#login-submit',
    // After login, lands on /Selection (multi-account) or / (single-account)
    // The "Log off" link (href="javascript:logOut();") is present on both pages
    loginSuccessSelector: 'a[href*="logOut"], a[href="/Selection"]',
    badCredentialsSelector: '.validation-summary-errors, .field-validation-error, .text-danger',
    // Security question answer is "Olive" (stored in DB for all accounts)
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    // Ensure output folders exist for both vendor names
    const downloadPaths = {};
    for (const id of UTILITY_COMPANY_IDS) {
        downloadPaths[id] = await ensureFolderExists(UTILITY_NAMES[id]);
    }
    // Also set default download path for browserHelper
    browserHelper.__downloadPath = downloadPaths[474] || downloadPaths[66];

    // Gather accounts from both Tampa Electric (474) and TECO Peoples Gas (66)
    const allAccountsByLogin = new Map(); // key: "username||password" → { acctNums: [{acctNum, utilityId}], loginAccount }

    for (const utilityId of UTILITY_COMPANY_IDS) {
        try {
            const { uniqueAccounts } = await getAccounts(utilityId);
            debug(`Utility ${UTILITY_NAMES[utilityId]} (${utilityId}): ${uniqueAccounts.length} login(s)`);

            for (const acct of uniqueAccounts) {
                const key = `${acct.online_access_username}||${acct.online_access_password}`;
                if (!allAccountsByLogin.has(key)) {
                    allAccountsByLogin.set(key, {
                        loginAccount: acct,
                        accounts: [],
                    });
                }
                const entry = allAccountsByLogin.get(key);
                for (const acctNum of (acct.acct_nums || [])) {
                    entry.accounts.push({
                        acctNum: String(acctNum).trim(),
                        utilityId,
                        vendorName: UTILITY_NAMES[utilityId],
                    });
                }
            }
        } catch (err) {
            debug(`Error fetching accounts for utility ${utilityId}:`, err.message);
        }
    }

    debug(`Found ${allAccountsByLogin.size} unique login(s) across both utilities`);

    for (const [loginKey, { loginAccount, accounts }] of allAccountsByLogin) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} (${accounts.length} accounts) =====`);

        if (!accounts.length) {
            debug('No accounts to process for this login, skipping');
            continue;
        }

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount.online_access_username, accounts, downloadPaths);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====\n`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ──────────────────────────────────────

async function scrapeLogin(page, username, accounts, downloadPaths) {
    for (const { acctNum, utilityId, vendorName } of accounts) {
        debug(`[${username}] Processing account: ${acctNum} (${vendorName})`);
        try {
            const downloadPath = downloadPaths[utilityId];
            await downloadForAccount(page, acctNum, username, vendorName, downloadPath);
        } catch (err) {
            debug(`[${username}][${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Download the most recent bill for one account ───────────────────────────

async function downloadForAccount(page, acctNum, username, vendorName, downloadPath) {
    // ── 1. Navigate to Account Selection page ────────────────────────────────
    debug(`[${username}][${acctNum}] Navigating to Account Selection...`);
    await page.goto(SELECTION_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 1, 2);

    // Check if we're on the Selection page or redirected to home (single account)
    const currentUrl = page.url();
    const isSelectionPage = currentUrl.includes('/Selection');

    if (isSelectionPage) {
        // ── 2. Find and click the account row ────────────────────────────────
        debug(`[${username}][${acctNum}] Selecting account on Selection page...`);

        // Wait for the table to load
        await page.waitForSelector('table tr[data-pdsa-val]', { timeout: 30000 });

        // Check if the account is visible on the current page
        let accountFound = await page.evaluate((targetAcctNum) => {
            const row = document.querySelector(`tr[data-pdsa-val="${targetAcctNum}"]`);
            return !!row;
        }, acctNum);

        // If not found, try searching for it
        if (!accountFound) {
            debug(`[${username}][${acctNum}] Account not visible, searching...`);
            const searchInput = await page.$('input[placeholder*="Account Number"]');
            if (searchInput) {
                await searchInput.click({ clickCount: 3 });
                await page.type('input[placeholder*="Account Number"]', acctNum, { delay: 50 });
                await randomSleepDuration(debug, 0.5, 1);

                // Submit the search form
                await Promise.all([
                    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => null),
                    page.evaluate(() => {
                        const btn = document.querySelector('input[type="submit"][value="Apply"], button[type="submit"]');
                        if (btn) btn.click();
                    }),
                ]);
                await randomSleepDuration(debug, 1, 2);

                accountFound = await page.evaluate((targetAcctNum) => {
                    const row = document.querySelector(`tr[data-pdsa-val="${targetAcctNum}"]`);
                    return !!row;
                }, acctNum);
            }
        }

        if (!accountFound) {
            debug(`[${username}][${acctNum}] Account not found on Selection page — skipping`);
            return;
        }

        // Click the account row — this sets hidden fields and submits the form
        debug(`[${username}][${acctNum}] Clicking account row...`);
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate((targetAcctNum) => {
                const row = document.querySelector(`tr[data-pdsa-val="${targetAcctNum}"]`);
                if (row) row.click();
            }, acctNum),
        ]);
        await randomSleepDuration(debug, 1, 2);
    }

    // ── 3. On Home Page — extract bill date and invoice ID ───────────────────
    debug(`[${username}][${acctNum}] On Home Page, extracting bill info...`);

    // Wait for the Bill History section to load
    // The "View" links in the Bill History table point to:
    //   /InteractiveBill/ViewBill?caid={acctNum}&inid=ISU{invoiceId}
    await page.waitForSelector('a[href*="/InteractiveBill/ViewBill"]', { timeout: 30000 }).catch(() => null);

    const billInfo = await page.evaluate(() => {
        // Extract bill date from Current Bill section
        // Looks for "Bill Date: MM/DD/YYYY" in the page text
        const bodyText = document.body.textContent;
        let billDate = null;

        const billDateMatch = bodyText.match(/Bill Date:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (billDateMatch) {
            const [, m, d, y] = billDateMatch;
            billDate = `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}`;
        }

        // Extract the invoice ID from the first "View" link in the Bill History table
        // href="/InteractiveBill/ViewBill?caid=221007180237&inid=ISU664964636352"
        let invoiceId = null;
        const viewLinks = document.querySelectorAll('a[href*="/InteractiveBill/ViewBill"]');
        if (viewLinks.length > 0) {
            const href = viewLinks[0].getAttribute('href');
            const inidMatch = href.match(/inid=(ISU\d+)/);
            if (inidMatch) {
                invoiceId = inidMatch[1];
            }
        }

        // Also try to get the bill date from the first row of the bill history table
        // if we couldn't get it from the Current Bill section
        if (!billDate && viewLinks.length > 0) {
            // The bill history table rows contain: Bill date | Amount | Due date | View bill
            const row = viewLinks[0].closest('tr');
            if (row) {
                const cells = row.querySelectorAll('td');
                if (cells.length > 0) {
                    // First cell is the bill date in format MM/DD/YYYY
                    const cellText = cells[0].textContent.trim();
                    const cellMatch = cellText.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
                    if (cellMatch) {
                        const [, m, d, y] = cellMatch;
                        billDate = `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}`;
                    }
                }
            }
        }

        return { billDate, invoiceId };
    });

    if (!billInfo.invoiceId) {
        debug(`[${username}][${acctNum}] No invoice ID found — skipping`);
        return;
    }

    if (!billInfo.billDate) {
        debug(`[${username}][${acctNum}] No bill date found — skipping`);
        return;
    }

    debug(`[${username}][${acctNum}] Bill date: ${billInfo.billDate}, Invoice: ${billInfo.invoiceId}`);

    // ── 4. Fetch PDF from download URL ───────────────────────────────────────
    // The download URL is: /ContractAccount/BillDownload?invoiceId=ISU{invoiceId}
    // This returns a PDF file directly when called with session cookies.
    const pdfUrl = `/ContractAccount/BillDownload?invoiceId=${billInfo.invoiceId}`;
    debug(`[${username}][${acctNum}] Fetching PDF from ${pdfUrl}...`);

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
        }, pdfUrl);
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed: ${e.message}`);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length ?? 0} bytes) — skipping`);
        return;
    }

    // ── 5. Save file ─────────────────────────────────────────────────────────
    const targetFileName = `${vendorName}_${acctNum}_${billInfo.billDate}.pdf`;
    const targetFilePath = path.join(downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
