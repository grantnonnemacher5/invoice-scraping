require("dotenv").config();
const debug = require('debug')('ep-scraper:sturgeonbay');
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

// utility_company_id = 1854
const UTILITY_COMPANY_ID = 1854;

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: Sturgeon Bay Utilities (SBU) — MyAccount portal
//       ASP.NET MVC app at myaccount.sbunet.com, powered by Invoyage/myinvoice
//
// Login flow:
//   URL: https://myaccount.sbunet.com/
//   Form: form.loginForm → POST /Home/Login
//   Fields:
//     #LoginEmail  (input[type="text"], placeholder "Email Address")
//     #LoginPassword (input[type="password"], placeholder "Password")
//   Submit: button.loginBtn (class="btn-primary loginBtn")
//   Post-login: redirects through /Integration/LoginActions (loading spinner)
//               → lands on /Dashboard
//   Success indicator: nav link "View/Pay Bill" (a[href="/ManageAccounts"]) or
//                      the Dashboard page itself (/Dashboard URL)
//   Bad credentials: span[data-valmsg-for="LoginErrorMessage"] becomes visible
//
// All accounts (4 in CSV, ~19 total under this login) are accessible from a
// single login. No per-account login switching needed.
//
// Per-account bill download flow:
//   1. Navigate to /ManageAccounts (Manage Accounts / View/Pay Bill page)
//   2. Page lists all active accounts with "View Latest Bill" links
//   3. Each "View Latest Bill" is an <a class="viewExternalBill"> inside a
//      <form action="/Bill/ViewExternalBill" method="POST" target="_blank">
//      containing hidden fields:
//        - __RequestVerificationToken (CSRF token)
//        - billIdentifier: acctNum (no dashes) + bill date YYYYMMDD
//          e.g. "10034460020260407" = acct 1003446-00, bill date 2026-04-07
//        - encryptedbillIdentifier (encrypted version)
//        - encryptedAccountNumber
//        - billDate: "4/7/2026 12:00:00 AM"
//        - pin: (empty)
//        - encryptedLedgerEntryType
//        - billDueDate: "5/3/2026 12:00:00 AM"
//        - zipCode
//   4. Submitting the form (POST /Bill/ViewExternalBill) returns a PDF
//      in the response body
//   5. We submit the form via fetch() with the form data to capture the PDF
//      bytes directly, avoiding the target="_blank" new-tab behavior
//
// Bill date extraction:
//   From the form's hidden "billDate" field: "M/D/YYYY H:MM:SS AM" → YYYYMMDD
//   Or from the billIdentifier: last 8 characters are the date in YYYYMMDD
//
// Account switching:
//   Not needed — all accounts are listed on the /ManageAccounts page
//   simultaneously. Each has its own View Latest Bill form.

const LOGIN_URL = 'https://myaccount.sbunet.com/';
const MANAGE_ACCOUNTS_URL = 'https://myaccount.sbunet.com/ManageAccounts';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 2 });

            await loginToMyAccount(
                browserHelper,
                loginAccount.online_access_username,
                loginAccount.online_access_password
            );

            await scrapeAllAccounts(browserHelper, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login to myaccount.sbunet.com ────────────────────────────────────────────
// Direct login at myaccount.sbunet.com — simpler than going through sbunet.com
// homepage overlay. The form POSTs to /Home/Login, then redirects through
// /Integration/LoginActions (loading page with progress bar) before landing
// on /Dashboard.
async function loginToMyAccount(browserHelper, username, password) {
    const page = browserHelper.page;

    debug(`[${username}] Navigating to login page: ${LOGIN_URL}`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);

    // Wait for login form to be ready
    await page.waitForSelector('#LoginEmail', { visible: true, timeout: 20000 });

    // Fill credentials using evaluate (rule: always click/set values via evaluate)
    debug(`[${username}] Filling login credentials...`);
    await page.evaluate((u) => {
        const emailInput = document.getElementById('LoginEmail');
        emailInput.value = u;
        emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    }, username);

    await page.evaluate((p) => {
        const passInput = document.getElementById('LoginPassword');
        passInput.value = p;
        passInput.dispatchEvent(new Event('input', { bubbles: true }));
    }, password);
    await randomSleepDuration(debug, 1, 2);

    // Submit the login form via evaluate (click the Login button)
    debug(`[${username}] Submitting login form...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 }),
        page.evaluate(() => {
            document.querySelector('button.loginBtn').click();
        }),
    ]);

    // After form submission, we may land on /Integration/LoginActions (loading page)
    // which shows "We are retrieving your latest data..." with a progress bar,
    // then auto-redirects to /Dashboard. Wait for the Dashboard to load.
    debug(`[${username}] Waiting for post-login redirect...`);
    const currentUrl = page.url();
    if (currentUrl.includes('/Integration/LoginActions') || currentUrl.includes('/Home/Login')) {
        // Still on loading/login page — wait for navigation to Dashboard
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
    }
    await randomSleepDuration(debug, 2, 3);

    // Verify we're logged in by checking for the Dashboard or ManageAccounts page
    const finalUrl = page.url();
    if (finalUrl.includes('/Dashboard') || finalUrl.includes('/ManageAccounts')) {
        debug(`[${username}] Logged in successfully — landed on ${finalUrl}`);
    } else {
        // Check for bad credentials error
        const errorText = await page.evaluate(() => {
            const errorSpan = document.querySelector('span[data-valmsg-for="LoginErrorMessage"]');
            return errorSpan ? errorSpan.textContent.trim() : '';
        });
        if (errorText) {
            throw new Error(`Bad credentials: ${errorText}`);
        }
        // May still be loading — wait a bit more and check again
        debug(`[${username}] Unexpected URL after login: ${finalUrl}, waiting...`);
        await page.waitForFunction(
            () => window.location.href.includes('/Dashboard') || window.location.href.includes('/ManageAccounts'),
            { timeout: 60000 }
        );
        debug(`[${username}] Logged in successfully after additional wait`);
    }

    // Dismiss any modal that may appear after login (e.g., MyAccount features overlay)
    await dismissPostLoginModal(page);
}

// ─── Dismiss any post-login modal/overlay ────────────────────────────────────
// After login, a "MyAccount" features modal sometimes appears. Close it if present.
async function dismissPostLoginModal(page) {
    await randomSleepDuration(debug, 1, 2);
    const dismissed = await page.evaluate(() => {
        // Look for close button on any modal overlay
        const closeBtn = document.querySelector('.modal .close, .modal .btn-close, [data-dismiss="modal"], [data-bs-dismiss="modal"]');
        if (closeBtn) { closeBtn.click(); return true; }
        // Also check for the X button in the MyAccount modal
        const xBtn = document.querySelector('.modal-header button, .closeButton');
        if (xBtn) { xBtn.click(); return true; }
        return false;
    });
    if (dismissed) {
        debug('Dismissed post-login modal');
        await randomSleepDuration(debug, 1, 2);
    }
}

// ─── Process all accounts for this login ──────────────────────────────────────
async function scrapeAllAccounts(browserHelper, acctNums) {
    const { page } = browserHelper;

    debug(`Navigating to Manage Accounts: ${MANAGE_ACCOUNTS_URL}`);
    await page.goto(MANAGE_ACCOUNTS_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 2, 3);

    // Wait for the accounts list to render — look for the "View Latest Bill" links
    await page.waitForSelector('a.viewExternalBill', { timeout: 30000 });
    debug('Manage Accounts page loaded — View Latest Bill links present');

    // Collect all available bill forms on the page for our target accounts
    const billForms = await page.evaluate(() => {
        const forms = Array.from(document.querySelectorAll('form[action="/Bill/ViewExternalBill"]'));
        return forms
            .filter(f => f.name.startsWith('SmallViewBill_'))
            .map(f => {
                const token = f.querySelector('input[name="__RequestVerificationToken"]')?.value || '';
                const billIdentifier = f.querySelector('input[name="billIdentifier"]')?.value || '';
                const encBillId = f.querySelector('input[name="encryptedbillIdentifier"]')?.value || '';
                const encAcctNum = f.querySelector('input[name="encryptedAccountNumber"]')?.value || '';
                const billDate = f.querySelector('input[name="billDate"]')?.value || '';
                const pin = f.querySelector('input[name="pin"]')?.value || '';
                const encLedgerType = f.querySelector('input[name="encryptedLedgerEntryType"]')?.value || '';
                const billDueDate = f.querySelector('input[name="billDueDate"]')?.value || '';
                const zipCode = f.querySelector('input[name="zipCode"]')?.value || '';

                return {
                    formName: f.name,
                    token,
                    billIdentifier,
                    encBillId,
                    encAcctNum,
                    billDate,
                    pin,
                    encLedgerType,
                    billDueDate,
                    zipCode,
                };
            });
    });

    debug(`Found ${billForms.length} bill form(s) on the page`);

    for (const acctNum of acctNums) {
        debug(`\n[${acctNum}] Processing account...`);
        try {
            await downloadBillForAccount(browserHelper, String(acctNum), billForms);
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 1, 3);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadBillForAccount(browserHelper, acctNum, billForms) {
    const { page } = browserHelper;

    // Match the account number to a bill form
    // Account numbers like "1003446-00" → strip dashes → "100344600"
    // The billIdentifier starts with the stripped account number
    const strippedAcct = acctNum.replace(/-/g, '');
    const matchingForm = billForms.find(f => f.billIdentifier.startsWith(strippedAcct));

    if (!matchingForm) {
        debug(`[${acctNum}] No matching bill form found on Manage Accounts page — skipping`);
        return;
    }

    debug(`[${acctNum}] Found bill form: ${matchingForm.formName}`);
    debug(`[${acctNum}] Bill identifier: ${matchingForm.billIdentifier}`);
    debug(`[${acctNum}] Bill date raw: ${matchingForm.billDate}`);

    // ── 1. Extract bill date ──────────────────────────────────────────────────
    const billDate = parseBillDate(matchingForm.billDate, matchingForm.billIdentifier);
    if (!billDate) {
        debug(`[${acctNum}] Could not parse bill date — skipping`);
        return;
    }
    debug(`[${acctNum}] Bill date: ${billDate}`);

    // ── 2. Submit the form via fetch() to get the PDF bytes ───────────────────
    // The form normally POSTs to /Bill/ViewExternalBill with target="_blank",
    // which opens the PDF in a new tab. Instead, we use fetch() inside the page
    // context with the same form data to capture the PDF response directly.
    const buffer = await fetchBillPdf(page, matchingForm, acctNum);
    if (!buffer || buffer.length < 1000) {
        debug(`[${acctNum}] PDF too small (${buffer?.length ?? 0} bytes) — skipping`);
        return;
    }

    // ── 3. Save file ──────────────────────────────────────────────────────────
    const fileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, buffer);
    debug(`[${acctNum}] Saved: ${fileName} (${buffer.length} bytes)`);
}

// ─── Parse bill date from form data ──────────────────────────────────────────
// billDate field format: "M/D/YYYY H:MM:SS AM" (e.g., "4/7/2026 12:00:00 AM")
// Fallback: extract last 8 chars from billIdentifier (YYYYMMDD)
function parseBillDate(billDateStr, billIdentifier) {
    // Try parsing from billDate field first
    if (billDateStr) {
        const match = billDateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (match) {
            const [, month, day, year] = match;
            return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
        }
    }

    // Fallback: extract from billIdentifier (last 8 chars are YYYYMMDD)
    if (billIdentifier && billIdentifier.length >= 8) {
        const datePart = billIdentifier.slice(-8);
        // Validate it looks like a date: YYYYMMDD
        if (/^20\d{6}$/.test(datePart)) {
            return datePart;
        }
    }

    return null;
}

// ─── Fetch bill PDF via in-page fetch (carries session cookies) ──────────────
// Constructs a FormData POST matching the hidden form fields and fetches the PDF
// as an ArrayBuffer, then returns it as a Node.js Buffer.
async function fetchBillPdf(page, formData, acctNum) {
    try {
        const base64 = await page.evaluate(async (fd) => {
            const params = new URLSearchParams();
            params.append('__RequestVerificationToken', fd.token);
            params.append('billIdentifier', fd.billIdentifier);
            params.append('encryptedbillIdentifier', fd.encBillId);
            params.append('encryptedAccountNumber', fd.encAcctNum);
            params.append('billDate', fd.billDate);
            params.append('pin', fd.pin);
            params.append('encryptedLedgerEntryType', fd.encLedgerType);
            params.append('billDueDate', fd.billDueDate);
            params.append('zipCode', fd.zipCode);

            const res = await fetch('/Bill/ViewExternalBill', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                credentials: 'include',
                body: params.toString(),
            });

            if (!res.ok) {
                throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }

            // Check content type — should be PDF
            const contentType = res.headers.get('content-type') || '';
            if (!contentType.includes('pdf') && !contentType.includes('octet-stream')) {
                // Might have returned an HTML error page
                const text = await res.text();
                throw new Error(`Unexpected content type: ${contentType}. Body starts with: ${text.substring(0, 200)}`);
            }

            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, formData);

        return Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }
}

main();
