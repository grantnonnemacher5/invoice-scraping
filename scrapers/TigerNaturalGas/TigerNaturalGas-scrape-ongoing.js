require("dotenv").config();
const debug = require('debug')('ep-scraper:tigernaturalgas');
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

// utility_company_id = 282
const UTILITY_COMPANY_ID = 282;

// ─── Verified via Chrome inspection on 2026-03-24 ─────────────────────────────
//
// Site: ASP.NET MVC server-rendered portal at customerportal.tigernaturalgas.com
//
// Login flow:
//   URL: https://customerportal.tigernaturalgas.com/Account/Login
//   1. Fill #Email and #Password
//   2. Click input[type="submit"] ("Log in")
//   3. Success: redirects to home page with select#AccountsID visible
//
// Per-account flow (multiple accounts share one login):
//   Home page: https://customerportal.tigernaturalgas.com/
//   1. Read select#AccountsID options — values are the account numbers directly
//      (e.g. "04385-10", "04385-01") — no padding needed
//   2. For each account number to process:
//      a. Set select#AccountsID.value to the account number
//      b. Submit form#TheForm (POST to /) via evaluate — triggers full page reload
//         The dropdown's onchange is: document.getElementById('TheForm').submit()
//      c. Wait for navigation (waitForNavigation networkidle0)
//   3. Read invoice date from first row of the Invoices table (second .table-striped):
//         td[0]: "M/D/YYYY" → parsed to YYYYMMDD
//   4. Read PDF link href from td[3] of first row:
//         href="/Home/Download?invoiceId=XXXXX"
//   5. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'})) — base64 round-trip
//      (Same pattern as CityOfFargo; Content-Disposition header is blocked from JS headers
//       API, so fetch+arrayBuffer is the reliable cross-session download method)
//   6. Save as TigerNaturalGas_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://customerportal.tigernaturalgas.com/Account/Login";
const BASE_URL  = "https://customerportal.tigernaturalgas.com";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#Email',
    passwordSelector: '#Password',
    // The only input[type="submit"] on the login page (value="Log in")
    loginButtonSelector: 'input[type="submit"]',
    // The Change Account dropdown is only rendered on the authenticated home page
    loginSuccessSelector: 'select#AccountsId,select#AccountsID',
    // ASP.NET MVC server-side validation summary; also covers .text-danger inline errors
    badCredentialsSelector: '.validation-summary-errors, .text-danger',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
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

// ─── Process all accounts for one login session ────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // After login the home page is already loaded with account info and invoices.
    // Wait for the Change Account dropdown to confirm the page is ready.
    await page.waitForSelector('select#AccountsId', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Read all options from the dropdown. Values are the raw account numbers
    // (e.g. "04385-10") — no zero-padding transformation needed.
    const availableOptions = await page.evaluate(() =>
        Array.from(document.querySelectorAll('select#AccountsId option'))
            .map(o => o.value.trim())
            .filter(v => v !== '') // skip the "--Change Account--" placeholder
    );
    debug(`[${online_access_username}] Dropdown has ${availableOptions.length} account(s):`, availableOptions);

    // Deduplicate: the DB join can produce duplicate rows for multi-meter accounts
    const uniqueAcctNums = [...new Set(acctNums.map(String))];
    debug(`[${online_access_username}] Unique account numbers to process: ${uniqueAcctNums.length}`);

    for (const acctNum of uniqueAcctNums) {
        if (!availableOptions.includes(acctNum)) {
            debug(`[${online_access_username}][${acctNum}] Not found in dropdown — skipping`);
            continue;
        }

        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, acctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Switch the account dropdown and wait for the page reload ─────────────────
//
// The dropdown's onchange fires: document.getElementById('TheForm').submit()
// This is a full page POST to /, not an AJAX call — we wait for navigation.
async function selectAccount(page, acctNum, username) {
    // Read the currently displayed Customer Number from the account info table
    // to avoid an unnecessary page reload if the right account is already shown.
    const currentAcct = await page.evaluate(() => {
        const rows = Array.from(
            document.querySelectorAll('table.table-striped')[0]?.querySelectorAll('tr') || []
        );
        const custRow = rows.find(r => r.cells[0]?.textContent.trim() === 'Customer Number:');
        return custRow?.cells[1]?.textContent.trim() || null;
    });

    if (currentAcct === acctNum) {
        debug(`[${username}][${acctNum}] Account already displayed — skipping switch`);
        return;
    }

    debug(`[${username}][${acctNum}] Switching to account via dropdown`);

    // Set dropdown value and submit the form. We set up waitForNavigation BEFORE
    // the submit to avoid any race between the POST firing and our listener.
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }),
        page.evaluate((val) => {
            const sel = document.querySelector('select#AccountsId');
            sel.value = val;
            document.getElementById('TheForm').submit();
        }, acctNum),
    ]);

    await randomSleepDuration(debug, 1, 2);
    debug(`[${username}][${acctNum}] Account switch complete`);
}

// ─── Download the most recent bill PDF for one account ────────────────────────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Switch to the correct account ──────────────────────────────────────
    await selectAccount(page, acctNum, username);

    // ── 2. Read invoice date and PDF link from the first row of invoice table ──
    // The invoice table is the second .table-striped on the page.
    // Row structure: Invoice Date (M/D/YYYY) | Invoice Number | Invoice Amount | Invoice (PDF icon)
    const invoiceInfo = await page.evaluate(() => {
        const tables = document.querySelectorAll('table.table-striped');
        const invoiceTable = tables[1];
        const firstRow = invoiceTable?.querySelector('tbody tr');
        if (!firstRow) return null;

        const cells = firstRow.querySelectorAll('td');
        const dateText = cells[0]?.textContent?.trim();             // "M/D/YYYY"
        const link = cells[3]?.querySelector('a[href*="/Home/Download"]');
        const href = link?.getAttribute('href');                     // "/Home/Download?invoiceId=XXXXX"

        return (dateText && href) ? { dateText, href } : null;
    });

    if (!invoiceInfo) {
        debug(`[${username}][${acctNum}] No invoice row found — skipping`);
        return;
    }

    // ── 3. Parse date M/D/YYYY → YYYYMMDD ─────────────────────────────────────
    const dateMatch = invoiceInfo.dateText.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!dateMatch) {
        debug(`[${username}][${acctNum}] Unrecognised date format "${invoiceInfo.dateText}" — skipping`);
        return;
    }
    const invoiceDate = `${dateMatch[3]}${dateMatch[1].padStart(2, '0')}${dateMatch[2].padStart(2, '0')}`;
    debug(`[${username}][${acctNum}] Most recent invoice date: ${invoiceDate}`);

    // ── 4. Fetch the PDF with active session credentials ──────────────────────
    const pdfUrl = `${BASE_URL}${invoiceInfo.href}`;
    debug(`[${username}][${acctNum}] PDF URL: ${pdfUrl}`);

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
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer suspiciously small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 5. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
