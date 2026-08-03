require("dotenv").config();
const debug = require('debug')('ep-scraper:saskpower');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 376 (from CSV)
const UTILITY_COMPANY_ID = 376;
const DASHBOARD_URL = 'https://www.saskpower.com/profile/my-dashboard';

// ─── Verified via Chrome inspection on 2026-03-22 ────────────────────────────
//
// Login: Azure B2C at saskpowerb2c.b2clogin.com
//   1. Navigate to DASHBOARD_URL → redirected to B2C login
//   2. Fill #signInName (email) and #password
//   3. Click #next button
//   4. Redirected back to /profile/my-dashboard
//
// Per-account flow (all accounts share one login):
//   1. Open Select2 dropdown (.select2-selection--single click)
//   2. Type account number into search box (.select2-search__field)
//   3. Dispatch mousedown+click on matching .select2-results__option
//   4. Wait for #btnPowerBillBtnPdfURL to appear with non-empty data-documentid
//   5. Read CurrentMeterReadEndDate from #MonthlyPowerUsageObj JSON
//   6. Arm waitForResponse for GetViewBillImageURL API
//   7. Click #btnPowerBillBtnPdfURL
//   8. Decode base64 fileBody from JSON response, save PDF
//
// File naming: SaskPower_<acct-num-dashes>_<YYYYMMDD>.pdf
//   Date = end date of "Current Power Use Period" (CurrentMeterReadEndDate)

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: DASHBOARD_URL, // overwritten after B2C redirect in openLoginPage()
    usernameSelector: '#signInName',
    passwordSelector: '#password',
    loginButtonSelector: '#next',
    loginSuccessSelector: '.select2-selection--single',
    badCredentialsSelector: '#errorDetails',
    online_access_username: null,
    online_access_password: null,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Accounts to scrape: ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 16,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        try {
            // Navigate to dashboard → captures B2C redirect URL
            await openLoginPage();

            await browserHelper.getPage()
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            })

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in`);

            // Wait for dashboard to fully load after B2C redirect
            await waitForDashboard();

            // Process each account number under this login
            await scrapeAccounts(loginAccount.acct_nums);

        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);

        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Navigate to dashboard, wait for B2C redirect, capture login URL ──────────
async function openLoginPage() {
    debug(`[${loginDetails.online_access_username}] Navigating to dashboard (will redirect to B2C)...`);
    const page = await browserHelper.getPage();
    await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle0' });
    // After redirect to B2C, wait for the email input to confirm we're on login page
    await page.waitForSelector(loginDetails.usernameSelector, { visible: true, timeout: 60000 });
    // Capture the actual B2C URL so browserHelper.logIn navigates to the right place
    loginDetails.loginUrl = page.url();
    debug(`[${loginDetails.online_access_username}] B2C login page at: ${loginDetails.loginUrl}`);
}

// ─── Wait for dashboard to load after login redirect ──────────────────────────
async function waitForDashboard() {
    const page = browserHelper.page;
    debug(`[${loginDetails.online_access_username}] Waiting for dashboard...`);
    // Wait for the Select2 account switcher to appear (confirms dashboard loaded)
    await page.waitForSelector('.select2-selection--single', { visible: true, timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);
    debug(`[${loginDetails.online_access_username}] Dashboard ready`);
}

// ─── Iterate over account numbers for one login ───────────────────────────────
async function scrapeAccounts(acctNums) {
    for (const acctNum of acctNums) {
        debug(`[${acctNum}] Processing...`);
        try {
            await switchToAccount(acctNum);
            await downloadBill(acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error: ${err.message}`);
           
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Switch the Select2 account dropdown to the target account ────────────────
const MAX_SWITCH_ATTEMPTS = 2;

async function switchToAccount(acctNum) {
    const page = browserHelper.page;

    // Check if this account is already loaded (skip re-selecting)
    const currentAccount = await page.evaluate(() => {
        return document.querySelector('#select2-selectAccount-container')?.title?.trim() || '';
    });
    if (currentAccount.startsWith(acctNum)) {
        debug(`[${acctNum}] Already selected, skipping switch`);
        return;
    }

    let lastError;
    for (let attempt = 1; attempt <= MAX_SWITCH_ATTEMPTS; attempt++) {
        try {
            await _switchToAccountAttempt(acctNum, page);
            return;
        } catch (err) {
            lastError = err;
            debug(`[${acctNum}] Switch attempt ${attempt}/${MAX_SWITCH_ATTEMPTS} failed: ${err.message}`);
            if (attempt < MAX_SWITCH_ATTEMPTS) {
                // Close any stale dropdown before retrying
                await page.evaluate(() => {
                    const field = document.querySelector('.select2-search__field');
                    if (field) field.value = '';
                    // Press Escape to close any open dropdown
                    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
                });
                await sleep(2000);
            }
        }
    }
    throw lastError;
}

async function _switchToAccountAttempt(acctNum, page) {
    // Wait for Select2 to become enabled (it's briefly disabled/greyed out on page load)
    debug(`[${acctNum}] Waiting for dropdown to become enabled...`);
    await page.waitForFunction(() => {
        const container = document.querySelector('.select2-container');
        return container && !container.classList.contains('select2-container--disabled');
    }, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Open the Select2 dropdown using a real Puppeteer click (trusted mouse event)
    // page.evaluate().click() dispatches untrusted events that Select2 ignores for opening
    debug(`[${acctNum}] Opening account dropdown...`);
    await page.click('.select2-selection--single');

    // Wait for the search input to appear inside the open dropdown
    await page.waitForSelector('.select2-search__field', { visible: true, timeout: 15000 });
    await randomSleepDuration(debug, 1, 2);

    // Clear any previous search text before typing
    await page.evaluate(() => {
        const field = document.querySelector('.select2-search__field');
        if (field) field.value = '';
    });

    // Type the account number to filter results (Select2 client-side search)
    await page.type('.select2-search__field', acctNum, { delay: 60 });
    await sleep(800); // allow Select2 debounce to filter results

    // Capture old documentId so we can wait for it to change after switching
    const oldDocumentId = await page.evaluate(() => {
        return document.querySelector('#btnPowerBillBtnPdfURL')?.getAttribute('data-documentid') || '';
    });

    // Find the matching option and dispatch mouse events (Select2 uses mousedown)
    const clicked = await page.evaluate((targetAcctNum) => {
        const options = Array.from(document.querySelectorAll('.select2-results__option'));
        // Match by prefix — accounts may have extra labels like "(Rose Parkade)"
        const option = options.find(o =>
            !o.classList.contains('select2-results__option--load-more') &&
            o.textContent.trim().startsWith(targetAcctNum)
        );
        if (!option) return false;
        option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
    }, acctNum);

    if (!clicked) {
        // Log what options were actually available for debugging
        const availableOptions = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('.select2-results__option'))
                .map(o => o.textContent.trim())
                .filter(t => t.length > 0);
        });
        throw new Error(`Account "${acctNum}" not found in dropdown. Available: [${availableOptions.join(', ')}]`);
    }

    // Wait for the bill download button to show a NEW documentId — not just any
    // non-empty value. The previous account's id lingers on the button until the
    // page finishes loading the new account, so checking for change (not just
    // existence) prevents reading stale data from the wrong account.
    debug(`[${acctNum}] Waiting for account data to load...`);
    await page.waitForFunction((oldId) => {
        const btn = document.querySelector('#btnPowerBillBtnPdfURL');
        const newId = btn?.getAttribute('data-documentid');
        return newId && newId !== oldId;
    }, { timeout: 45000 }, oldDocumentId);

    await randomSleepDuration(debug, 2, 3);
    debug(`[${acctNum}] Account data loaded`);
}

// ─── Download the most recent bill for the currently-loaded account ───────────
// Retries the full download flow up to MAX_BILL_DOWNLOAD_ATTEMPTS times to
// handle transient failures (truncated responses, network hiccups, stale DOM).
const MAX_BILL_DOWNLOAD_ATTEMPTS = 3;
const BILL_RETRY_DELAY_MS = 5000;

async function downloadBill(acctNum) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_BILL_DOWNLOAD_ATTEMPTS; attempt++) {
        try {
            return await _downloadBillAttempt(acctNum, attempt);
        } catch (err) {
            lastError = err;
            debug(`[${acctNum}] Download attempt ${attempt}/${MAX_BILL_DOWNLOAD_ATTEMPTS} failed: ${err.message}`);
            if (attempt < MAX_BILL_DOWNLOAD_ATTEMPTS) {
                debug(`[${acctNum}] Retrying in ${BILL_RETRY_DELAY_MS / 1000}s...`);
                await sleep(BILL_RETRY_DELAY_MS);
            }
        }
    }
    throw lastError;
}

async function _downloadBillAttempt(acctNum, attempt) {
    const page = browserHelper.page;

    // ── 1. Read the bill period end date from the hidden JSON blob ─────────────
    // The #MonthlyPowerUsageObj element can be empty briefly after an account
    // switch, so poll for up to 10 seconds before giving up.
    let billDateStr = null;
    const dateReadStart = Date.now();
    const DATE_READ_TIMEOUT = 10000;
    while (!billDateStr && Date.now() - dateReadStart < DATE_READ_TIMEOUT) {
        billDateStr = await page.evaluate(() => {
            const el = document.querySelector('#MonthlyPowerUsageObj');
            if (!el || !el.textContent.trim()) return null;
            try {
                const obj = JSON.parse(el.textContent);
                return obj.CurrentMeterReadEndDate || null;
            } catch (e) {
                return null;
            }
        });
        if (!billDateStr) await sleep(500);
    }

    if (!billDateStr) {
        throw new Error(`[${acctNum}] Could not read CurrentMeterReadEndDate from #MonthlyPowerUsageObj after ${DATE_READ_TIMEOUT / 1000}s`);
    }

    // Format: "Mar 04, 2026" → "20260304"
    const d = new Date(billDateStr);
    if (isNaN(d.getTime())) {
        throw new Error(`[${acctNum}] Invalid date string from CurrentMeterReadEndDate: "${billDateStr}"`);
    }
    const formattedDate = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    debug(`[${acctNum}] Bill period end: ${billDateStr} → ${formattedDate}`);

    // ── 2. Get the document ID from the download button ───────────────────────
    const documentId = await page.evaluate(() => {
        return document.querySelector('#btnPowerBillBtnPdfURL')?.getAttribute('data-documentid') || null;
    });

    if (!documentId) {
        throw new Error(`[${acctNum}] No data-documentid on #btnPowerBillBtnPdfURL`);
    }
    debug(`[${acctNum}] documentId=${documentId}`);

    // ── 3. Arm response interceptors, then click the button ───────────────────
    // The button fires a POST to GetViewBillImageURL which returns the PDF as
    // base64 JSON. The site always fires this request twice (by design).
    // We collect BOTH responses so if the first is truncated we can try the second.
    const collectedResponses = [];
    const responseCollector = (res) => {
        if (res.url().includes('GetViewBillImageURL') && res.status() === 200) {
            collectedResponses.push(res);
        }
    };
    page.on('response', responseCollector);

    // Also keep waitForResponse as a primary mechanism with generous timeout
    const firstResponsePromise = page.waitForResponse(
        res => res.url().includes('GetViewBillImageURL') && res.status() === 200,
        { timeout: 90000 }
    ).catch(() => null);

    debug(`[${acctNum}] Clicking View/Download Bill button...`);
    await page.evaluate(() => {
        document.querySelector('#btnPowerBillBtnPdfURL')?.click();
    });

    // Wait for the first response to arrive
    await firstResponsePromise;

    // Give extra time for the second response (the site fires two)
    await sleep(3000);

    // Clean up listener
    page.off('response', responseCollector);

    if (collectedResponses.length === 0) {
        throw new Error(`[${acctNum}] GetViewBillImageURL response not received (timeout)`);
    }
    debug(`[${acctNum}] Collected ${collectedResponses.length} GetViewBillImageURL response(s)`);

    // ── 4. Parse the JSON response and decode the PDF ─────────────────────────
    // Try each collected response. Use response.text() instead of .json() for
    // better diagnostics — .json() gives no info about what was actually received.
    let billData = null;
    let parseErrors = [];
    for (let i = 0; i < collectedResponses.length; i++) {
        const resp = collectedResponses[i];
        let bodyText;
        try {
            bodyText = await resp.text();
        } catch (e) {
            parseErrors.push(`Response ${i + 1}: failed to read body — ${e.message}`);
            continue;
        }

        if (!bodyText || bodyText.length === 0) {
            parseErrors.push(`Response ${i + 1}: empty body`);
            continue;
        }

        try {
            billData = JSON.parse(bodyText);
            debug(`[${acctNum}] Parsed response ${i + 1} successfully (${bodyText.length} chars)`);
            break;
        } catch (e) {
            // Log a preview of the truncated body to aid debugging
            const preview = bodyText.length > 200
                ? bodyText.substring(0, 100) + '...[truncated]...' + bodyText.substring(bodyText.length - 80)
                : bodyText;
            parseErrors.push(`Response ${i + 1}: JSON parse failed (${bodyText.length} chars) — ${e.message} — preview: ${preview}`);
            continue;
        }
    }

    if (!billData) {
        throw new Error(`[${acctNum}] All ${collectedResponses.length} GetViewBillImageURL response(s) failed to parse:\n  ${parseErrors.join('\n  ')}`);
    }

    if (!billData.fileBody) {
        // Log available keys to help debug unexpected response shapes
        const keys = Object.keys(billData).join(', ');
        throw new Error(`[${acctNum}] No fileBody in bill API response (keys: ${keys})`);
    }

    const pdfBuffer = Buffer.from(billData.fileBody, 'base64');
    if (pdfBuffer.length < 1000) {
        throw new Error(`[${acctNum}] PDF too small (${pdfBuffer.length} bytes) — likely an error response`);
    }

    // ── 5. Save the PDF ────────────────────────────────────────────────────────
    const cleanAcctNum = acctNum.replace(/\s+/g, '-');
    const targetFileName = `${vendor}_${cleanAcctNum}_${formattedDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${acctNum}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    return targetFilePath;
}

main();
