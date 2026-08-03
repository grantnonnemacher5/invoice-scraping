require("dotenv").config();
const debug = require('debug')('ep-scraper:cityoffargo');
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

// utility_company_id = 1366
const UTILITY_COMPANY_ID = 1366;

// ─── Verified via Chrome inspection on 2026-03-24 ─────────────────────────────
//
// Site: ASP.NET MVC / server-rendered SPA at myfargo.epayub.com
//       (Continental Utility Solutions platform)
//
// Login flow:
//   URL: https://myfargo.epayub.com/Account/Login
//   1. Fill #Username and #Password
//   2. Click input#btn-login (type="submit")
//   3. Success: lands on https://myfargo.epayub.com/ with select#AccountId visible
//
// Per-login flow (multiple accounts share one login):
//   Home page: https://myfargo.epayub.com/
//   1. Read select#AccountId options → zero-padded 12-digit account numbers
//      e.g. "600012151" → "000600012151", option value is an internal integer ID
//   2. For each acctNum to process:
//      a. If already selected, skip the switch step
//      b. Otherwise: set select#AccountId.value to the matching option's value,
//         dispatch native "change" event (bubbles:true)
//         The page performs an AJAX refresh of all widgets (no full reload)
//      c. Wait for GET /api/customers/.../locations/{locationId}/recentBills → 200
//         (locationId == dropdown option value; confirmed via Chrome network inspector)
//         This is more reliable than polling DOM state — it fires when the data
//         has arrived from the server, not just when old content was cleared.
//   3. Read billing date from first #billing-history .item:
//         text format: "M/D/YYYY$AMOUNT"  →  parsed to YYYYMMDD
//   4. Read href of the "View Current Bill" <a> link:
//         href="/Documents/Bill?customerId=XXXX&statementId=YYYY"
//         (link has target="_blank"; we do NOT click it — we fetch directly)
//   5. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//      URL: https://myfargo.epayub.com/Documents/Bill?customerId=X&statementId=Y
//      → Server returns the PDF binary directly (Content-Type: application/pdf)
//   6. Save as CityOfFargo_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://myfargo.epayub.com/Account/Login";
const BASE_URL  = "https://myfargo.epayub.com";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    // Use .evaluate()-based clicks throughout (avoids coordinate-based misses on
    // non-standard elements and matches the project's "always use evaluate" rule)
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    // Stable IDs on the login form (ASP.NET MVC naming)
    usernameSelector: '#Username',
    passwordSelector: '#Password',
    // input[type="submit"] — no need to differentiate; it's the only submit on the page
    loginButtonSelector: '#btn-login',
    // Only rendered on the authenticated home page
    loginSuccessSelector: 'select#AccountId',
    // ASP.NET MVC default server-side validation container
    badCredentialsSelector: '.validation-summary-errors',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            // Wide viewport matches the desktop layout seen in Chrome; without this
            // the default 800x600 can shift responsive elements off-screen.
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

    // After login the home page loads the billing-history widget via AJAX.
    // Wait for it before touching the dropdown so the first account's data is ready.
    debug(`[${online_access_username}] Waiting for billing history to load...`);
    await page.waitForSelector('#billing-history .item', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Read all options from the account dropdown once after login.
    // Option text is zero-padded to 12 digits; option value is an internal ID.
    const availableOptions = await page.evaluate(() =>
        Array.from(document.querySelectorAll('select#AccountId option')).map(o => ({
            value: o.value,
            text: o.text.trim(),
        }))
    );
    debug(`[${online_access_username}] Dropdown has ${availableOptions.length} account(s):`,
        availableOptions.map(o => o.text));

    // Deduplicate: the DB join (utility_accounts × utility_account_meters) can
    // produce multiple rows for the same account number when it has multiple meters.
    const uniqueAcctNums = [...new Set(acctNums.map(String))];
    debug(`[${online_access_username}] Deduped from ${acctNums.length} → ${uniqueAcctNums.length} unique accounts`);

    for (const acctNum of uniqueAcctNums) {
        // Pad account number to 12 digits to match the portal's display format
        const paddedAcct = String(acctNum).padStart(12, '0');
        const matchingOption = availableOptions.find(
            o => o.text === paddedAcct || o.text.replace(/\s.*$/, '') === paddedAcct
        );

        if (!matchingOption) {
            debug(`[${online_access_username}][${acctNum}] Not in dropdown (padded: "${paddedAcct}") — skipping`);
            continue;
        }

        debug(`[${online_access_username}] Processing account: ${acctNum} → option value ${matchingOption.value}`);
        try {
            await downloadForAccount(page, String(acctNum), matchingOption.value, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Switch the account dropdown and wait for the billing data to arrive ──────
async function selectAccount(page, acctNum, optionValue, username) {
    const currentValue = await page.evaluate(
        () => document.querySelector('select#AccountId')?.value ?? ''
    );

    if (currentValue === optionValue) {
        debug(`[${username}][${acctNum}] Account already selected`);
        return;
    }

    debug(`[${username}][${acctNum}] Switching dropdown to option value: ${optionValue}`);

    // The dropdown change fires several AJAX requests. We wait for the
    // /recentBills endpoint for this specific location — it is the definitive
    // signal that billing data has arrived from the server. Setting up the
    // waitForResponse listener BEFORE dispatching avoids any race condition.
    //
    // Confirmed URL pattern via Chrome network inspection:
    //   /api/customers/{customerId}/locations/{locationId}/recentBills
    // The locationId equals the dropdown option value (e.g. 30018, 30019).
    await Promise.all([
        page.waitForResponse(
            res => res.url().includes(`/locations/${optionValue}/recentBills`) && res.status() === 200,
            { timeout: 20000 }
        ),
        page.evaluate((val) => {
            const sel = document.querySelector('select#AccountId');
            sel.value = val;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, optionValue),
    ]);

    // Brief pause for the DOM to finish rendering the newly received data
    await randomSleepDuration(debug, 1, 2);
    debug(`[${username}][${acctNum}] Account switch confirmed (recentBills loaded)`);
}

// ─── Download the most recent bill PDF for one account ────────────────────────
async function downloadForAccount(page, acctNum, optionValue, username) {
    // ── 1. Switch to the correct account ──────────────────────────────────────
    await selectAccount(page, acctNum, optionValue, username);

    // ── 2. Read billing date from the first row of #billing-history ───────────
    // Text format: "M/D/YYYY$618.73"   →   parsed to YYYYMMDD
    const billingDate = await page.evaluate(() => {
        const item = document.querySelector('#billing-history .item');
        const match = item?.textContent.trim().match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        return match
            ? `${match[3]}${match[1].padStart(2, '0')}${match[2].padStart(2, '0')}`
            : null;
    });

    if (!billingDate) {
        debug(`[${username}][${acctNum}] No billing date found in history — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Most recent billing date: ${billingDate}`);

    // ── 3. Read the "View Current Bill" link href ──────────────────────────────
    // The link is: <a class="btn waves-effect waves-light" target="_blank"
    //                 href="/Documents/Bill?customerId=XXXX&statementId=YYYY">
    //               View Current Bill</a>
    // It updates with each AJAX account switch.
    const viewBillPath = await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(el => el.textContent.trim() === 'View Current Bill');
        return link ? link.getAttribute('href') : null;
    });

    if (!viewBillPath) {
        debug(`[${username}][${acctNum}] "View Current Bill" link not found — skipping`);
        return;
    }

    const pdfUrl = `${BASE_URL}${viewBillPath}`;
    debug(`[${username}][${acctNum}] PDF URL: ...${pdfUrl.slice(-60)}`);

    // ── 4. Fetch the PDF using the current session cookies ────────────────────
    // The URL returns the PDF binary directly (no redirect, no download prompt).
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
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
