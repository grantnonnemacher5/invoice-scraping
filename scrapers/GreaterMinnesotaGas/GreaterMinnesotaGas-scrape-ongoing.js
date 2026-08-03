require("dotenv").config();
const debug = require('debug')('ep-scraper:greaterminnesotagas');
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

// utility_company_id = 327
const UTILITY_COMPANY_ID = 327;

// ─── Verified via Chrome inspection on 2026-03-28 ─────────────────────────────
//
// Site: Dual-layer portal at changingliveswithenergy.starnik.net
//   - Login & home:          ASP.NET WebForms (RP_default.aspx / RP_Home.aspx)
//   - Transaction History:   React + MUI SPA at /RP/transaction-history
//
// Auth: Two layers
//   1. ASP.NET session cookie — set by the WebForms login POST
//   2. JWT in localStorage['auth-storage'].state.token — the React SPA mints
//      this against /RPAPI/... when it boots (reads the session cookie).
//      Required as a Bearer token for all /RPAPI/api/... calls.
//
// Login flow:
//   URL: https://changingliveswithenergy.starnik.net/RP_default.aspx
//   1. Fill #ctl04_ctl00_txtUserName and #ctl04_ctl00_txtPassword
//   2. Click #ctl04_ctl00_btnLogin (input[type="submit"])
//   3. Success: page redirects to /RP/home (React SPA); the authenticated
//      header renders [data-testid="button-account-menu"].
//      NOTE: an eBill Sign-Up modal fires on the home page — safely ignored
//            because we immediately navigate to /RP/transaction-history,
//            which unmounts it.  A persistent "Welcome to our updated
//            portal experience!" migration banner ([data-testid=
//            "migration-notification-banner"]) sits in the header on every
//            page; it's a 405×28 status banner, not a modal, and does not
//            block any interaction.
//
// Per-account flow (all accounts share one login):
//   1. Navigate to /RP/transaction-history
//   2. Wait for #resident-select (MUI combobox) to be visible
//   3. Get JWT: JSON.parse(localStorage['auth-storage']).state.token
//   4. For each account number:
//      a. Check combobox text — skip if already on the right account
//      b. page.evaluate → #resident-select.click() to open MUI listbox portal
//      c. Wait for [role="option"], then click [data-value="${acctNum}"]
//      d. Wait for combobox text to include acctNum
//      e. Find first tbody tr where cells[1].text === 'Invoice'
//      f. Date = cells[0].text → 'MM/DD/YY' → YYYYMMDD
//      g. Invoice ID from button data-testid="button-view-invoice-{invoiceId}"
//      h. GET https://changingliveswithenergy.starnik.net/RPAPI/api/invoice/download/{invoiceId}
//         with header: Authorization: Bearer {token}
//      i. Save as GreaterMinnesotaGas_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://changingliveswithenergy.starnik.net/RP_default.aspx";
const TRANSACTION_HISTORY_URL = "https://changingliveswithenergy.starnik.net/RP/transaction-history";
const PDF_BASE_URL = "https://changingliveswithenergy.starnik.net";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    // Stealth mode patches navigator.webdriver, Chrome automation flags, and all
    // the common fingerprinting vectors that trigger "suspicious activity" warnings.
    // __useDefaultUserAgent lets the stealth plugin own the UA so that the full
    // fingerprint stays internally consistent (mixing a custom UA with stealth can
    // cause detectable mismatches in navigator.userAgent vs. other browser properties).
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#ctl04_ctl00_txtUserName',
    passwordSelector: '#ctl04_ctl00_txtPassword',
    // Stable ASP.NET ID — the only submit button on the login form
    loginButtonSelector: '#ctl04_ctl00_btnLogin',
    // Authenticated-only header avatar button on the React SPA (/RP/home etc.).
    // Replaced the old ASP.NET '#ctl06_ctl00_btnLogout' selector after the
    // site moved login redirect from RP_Home.aspx to /RP/home in 2026.
    loginSuccessSelector: '[data-testid="button-account-menu"]',
    badCredentialsSelector: '.dnnFormMessage, .alert-danger, .text-danger',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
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

// ─── Process all accounts for one login session ───────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    debug(`[${online_access_username}] Navigating to Transaction History...`);
    await page.goto(TRANSACTION_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for React SPA to boot and render the account combobox
    await page.waitForSelector('#resident-select', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // The React SPA mints a JWT and stores it in localStorage when it boots.
    // We read it once here — it remains valid for the whole session.
    const token = await page.evaluate(() => {
        try {
            const authData = JSON.parse(localStorage.getItem('auth-storage') || '{}');
            return authData?.state?.token || null;
        } catch (_) { return null; }
    });

    if (!token) {
        throw new Error(`[${online_access_username}] JWT not found in localStorage — React SPA may not have initialised`);
    }
    debug(`[${online_access_username}] JWT acquired (${token.length} chars)`);

    // Deduplicate: DB join can produce duplicate rows for multi-meter accounts
    const uniqueAcctNums = [...new Set(acctNums.map(String))];
    debug(`[${online_access_username}] Unique accounts to process: ${uniqueAcctNums.length}`);

    for (const acctNum of uniqueAcctNums) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, acctNum, online_access_username, token);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Switch the MUI combobox to the target account ────────────────────────────
// Returns true if the account is now selected, false if it wasn't in the list.
//
// MUI Select renders its listbox in a DOM portal (appended to <body>), so the
// [role="option"] elements only exist while the dropdown is open.  We must
// open the dropdown first, then query the portal for the matching data-value.
async function selectAccount(page, acctNum, username) {
    // Skip if this account is already showing
    const currentText = await page.$eval(
        '#resident-select',
        el => el.textContent.trim()
    ).catch(() => '');

    if (currentText.includes(acctNum)) {
        debug(`[${username}][${acctNum}] Account already selected`);
        return true;
    }

    debug(`[${username}][${acctNum}] Switching from "${currentText.substring(0, 60)}..."`);

    // Open the MUI Select dropdown.
    // MUI Select opens its listbox portal on `mousedown`, not `click`.
    // A synthetic .click() via evaluate fires the wrong event and the portal
    // never renders — confirmed during Chrome inspection where .click() in the
    // console also had no effect, but a real CDP mouse event (mousedown) did.
    await page.evaluate(() => {
        document.getElementById('resident-select').dispatchEvent(
            new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, buttons: 1 })
        );
    });

    // Wait for listbox portal to appear in the DOM
    await page.waitForSelector('[role="option"]', { visible: true, timeout: 10000 });
    await randomSleepDuration(debug, 0.3, 0.7);

    // Click the matching option; close with Escape if not found
    const found = await page.evaluate((targetAcctNum) => {
        const opt = document.querySelector(`[data-value="${targetAcctNum}"]`);
        if (opt) {
            opt.click();
            return true;
        }
        // Option not in list — dismiss the open dropdown cleanly
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return false;
    }, acctNum);

    if (!found) {
        debug(`[${username}][${acctNum}] Account not found in dropdown — skipping`);
        return false;
    }

    // Wait for the combobox label to reflect the new selection
    await page.waitForFunction(
        (expectedAcctNum) => {
            const sel = document.getElementById('resident-select');
            return sel && sel.textContent.includes(expectedAcctNum);
        },
        { timeout: 15000 },
        acctNum
    );
    await randomSleepDuration(debug, 1, 2);
    return true;
}

// ─── Download the most recent bill PDF for one account ────────────────────────
async function downloadForAccount(page, acctNum, username, token) {
    // ── 1. Switch to the target account ──────────────────────────────────────
    const switched = await selectAccount(page, acctNum, username);
    if (!switched) return;

    // ── 2. Find the first invoice row in the table ────────────────────────────
    // Table columns: Date (MM/DD/YY) | Type | Description | Amount | Balance | [View Bill]
    // Only rows where Type === 'Invoice' carry a PDF button.
    const invoiceInfo = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('tbody tr'));
        for (const row of rows) {
            const cells = row.querySelectorAll('td');
            if (cells.length < 6) continue;
            if (cells[1]?.textContent.trim() !== 'Invoice') continue;

            const dateText = cells[0]?.textContent.trim();
            const btn = row.querySelector('[data-testid^="button-view-invoice-"]');
            const testId = btn?.getAttribute('data-testid') ?? '';
            const idMatch = testId.match(/button-view-invoice-(\d+)/);
            const invoiceId = idMatch?.[1];

            return (dateText && invoiceId) ? { dateText, invoiceId } : null;
        }
        return null;
    });

    if (!invoiceInfo) {
        debug(`[${username}][${acctNum}] No invoice row found — skipping`);
        return;
    }

    // ── 3. Parse date MM/DD/YY → YYYYMMDD ────────────────────────────────────
    const dateMatch = invoiceInfo.dateText.match(/^(\d{2})\/(\d{2})\/(\d{2})$/);
    if (!dateMatch) {
        debug(`[${username}][${acctNum}] Unrecognised date "${invoiceInfo.dateText}" — skipping`);
        return;
    }
    // All bills are post-2000 — prepend "20" to the 2-digit year
    const invoiceDate = `20${dateMatch[3]}${dateMatch[1]}${dateMatch[2]}`;
    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}, invoice ID: ${invoiceInfo.invoiceId}`);

    // ── 4. Fetch PDF with JWT Bearer token ────────────────────────────────────
    // Plain fetch({credentials:'include'}) returns 401 — the RPAPI requires the
    // explicit Authorization header.  The JWT comes from the React SPA's own
    // localStorage store, so it is always in scope on this page.
    const pdfUrl = `${PDF_BASE_URL}/RPAPI/api/invoice/download/${invoiceInfo.invoiceId}`;
    debug(`[${username}][${acctNum}] Fetching PDF: ${pdfUrl}`);

    let buffer;
    try {
        const base64 = await page.evaluate(async (url, bearerToken) => {
            const res = await fetch(url, {
                credentials: 'include',
                headers: { 'Authorization': `Bearer ${bearerToken}` },
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, pdfUrl, token);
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
