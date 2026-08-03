require("dotenv").config();
const debug = require('debug')('ep-scraper:engieresources');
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

// utility_company_id = 212 (from CSV)
const UTILITY_COMPANY_ID = 212;
const PORTAL_URL = 'https://accounts.engieresources.com';
const HISTORY_URL = `${PORTAL_URL}/account/history`;

// ─── Flow (verified via Chrome inspection on 2026-04-01) ─────────────────────
//
// Login: Azure B2C at engieportal.b2clogin.com
//   1. Navigate to PORTAL_URL → redirected to B2C login page
//   2. Fill #signInName (email) and #password
//   3. Click #next button
//   4. Redirected back to /dashboard
//
// Per-account flow:
//   1. Navigate to /account/history (or click "View Account History" on dashboard)
//   2. The search form has two Angular Material autocomplete inputs:
//      - #mat-input-0 → "Billing Account" (mat-autocomplete combobox)
//      - #mat-input-1 → "Utility Account" (mat-autocomplete combobox)
//      Account numbers may appear in EITHER dropdown depending on the login.
//   3. Type the account number into each field; if a mat-option suggestion
//      appears, click it. Then click Search.
//   4. Results load in an AG Grid table. Each "Bill" row has:
//      - Row data accessible via row.__agComponent.rowNode.data
//      - engieStatementId (e.g. "CES_10811897") — used for PDF download
//      - issueDate (e.g. "2026-03-03T00:00:00") — used for file naming
//      - Two icons per Bill row:
//        * <i class="material-icons">picture_as_pdf</i> → triggers
//          GET /Reports/ViewStatement/{engieStatementId} (downloads the PDF)
//        * <i class="material-icons">article</i> → backing sheet (NOT the invoice)
//   5. Intercept the ViewStatement API response to capture the PDF, or
//      use fetch() with session cookies to download it directly.
//
// File naming: EngieResources_<acct-num>_<YYYYMMDD>.pdf

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __customLoginWaitOptions: { waitUntil: 'networkidle2' },
    __postSubmitWaitOptions: { waitUntil: 'networkidle2' },
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: PORTAL_URL,
    usernameSelector: '#signInName',
    passwordSelector: '#password',
    loginButtonSelector: '#next',
    loginSuccessSelector: 'a[href="/dashboard"]',  // sidebar nav link, rendered once Angular app loads post-login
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
            utility_company_scraper_id: 0,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await performLogin(loginAccount);
            debug(`[${loginAccount.online_access_username}] Logged in`);

            await scrapeAccounts(loginAccount);

        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ────────────────────────────────────────────────────────────────────
// Portal uses Azure B2C. Navigate to portal → redirected to B2C → login → redirected back.
// Pattern follows SaskPower: pre-navigate to capture B2C URL, then call browserHelper.logIn().
async function performLogin(loginAccount) {
    const page = browserHelper.page;

    loginDetails.online_access_username = loginAccount.online_access_username;
    loginDetails.online_access_password = loginAccount.online_access_password;

    // Navigate to portal — this will redirect to B2C login
    debug(`[${loginAccount.online_access_username}] Navigating to portal (will redirect to B2C)...`);
    await page.goto(loginAccount.online_access_url || PORTAL_URL, { waitUntil: 'networkidle2' });
    await randomSleepDuration(debug, 3, 6);

    const currentUrl = page.url();
    debug(`[${loginAccount.online_access_username}] Landed on: ${currentUrl}`);

    // If already on the dashboard (session still valid), skip login
    if (currentUrl.includes('accounts.engieresources.com') && !currentUrl.includes('b2clogin')) {
        const hasLoginForm = await page.$('#signInName');
        if (!hasLoginForm) {
            debug(`[${loginAccount.online_access_username}] Already logged in`);
            return;
        }
    }

    // Wait for B2C login form to be ready
    await page.waitForSelector('#signInName', { visible: true, timeout: 60000 });

    // Capture the actual B2C URL so browserHelper.logIn() doesn't re-navigate
    // (it navigates to loginDetails.loginUrl at the start)
    loginDetails.loginUrl = page.url();
    debug(`[${loginAccount.online_access_username}] B2C login page at: ${loginDetails.loginUrl}`);

    // browserHelper.logIn() will:
    //   1. Navigate to loginUrl (B2C page — already there, so it's a no-op reload)
    //   2. Type username in #signInName
    //   3. Type password in #password
    //   4. Click #next → B2C processes login → multi-hop redirect → portal dashboard
    //   5. Wait for loginSuccessSelector (a[href="/dashboard"]) on the dashboard
    //
    // If logIn() fails (e.g. multi-hop redirect confuses the waitForSelector),
    // we catch the error and check if we actually landed on the portal anyway.
    try {
        await browserHelper.logIn(loginDetails);
    } catch (loginErr) {
        // Check if we ended up on the portal despite the error
        const postUrl = page.url();
        debug(`[${loginAccount.online_access_username}] logIn() threw: ${loginErr.message}, current URL: ${postUrl}`);
        if (postUrl.includes('accounts.engieresources.com') && !postUrl.includes('b2clogin')) {
            debug(`[${loginAccount.online_access_username}] Landed on portal despite error — continuing`);
        } else if (postUrl.includes('b2clogin')) {
            // Still on B2C — wait for redirect to finish
            debug(`[${loginAccount.online_access_username}] Still on B2C, waiting for redirect...`);
            await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null);
            const finalUrl = page.url();
            if (!finalUrl.includes('accounts.engieresources.com')) {
                throw new Error(`Login failed — stuck at: ${finalUrl}`);
            }
        } else {
            throw loginErr;
        }
    }

    // Ensure the Angular app has fully bootstrapped by waiting for a known element
    await page.waitForSelector('a[href="/dashboard"], a[href="/account/history"]', {
        visible: true,
        timeout: 30000,
    }).catch(() => debug(`[${loginAccount.online_access_username}] Dashboard nav not found, but continuing...`));

    await randomSleepDuration(debug, 2, 4);
    debug(`[${loginAccount.online_access_username}] Login complete, now at: ${page.url()}`);
}

// ─── Scrape all accounts for one login ────────────────────────────────────────
async function scrapeAccounts(loginAccount) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    for (const acctNum of loginAccount.acct_nums) {
        debug(`[${acctNum}] Processing...`);
        try {
            await navigateToAccountHistory();
            await searchForAccount(acctNum);
            await downloadMostRecentBill(acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error: ${err.message}`);
            await savePuppeteerError(
                {
                    utility_company_scraper_id: 0,
                    acct_num: acctNum,
                    online_access_username: loginAccount.online_access_username,
                    screenshots: browserHelper.screenshotLog,
                },
                err
            );
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Step 1: Navigate to Account History page ─────────────────────────────────
// ALWAYS force a fresh page load so Angular's form state is completely clean.
// Reusing the same page between accounts causes stale FormControl values,
// ghost AG Grid rows from the previous search, and linked-dropdown confusion.
async function navigateToAccountHistory() {
    const page = browserHelper.page;

    debug('Navigating to Account History page (fresh load)...');
    await page.goto(HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);

    // Wait for the Angular Material autocomplete inputs to be ready
    await page.waitForSelector('#mat-input-0', { visible: true, timeout: 30000 });
    debug(`Account History page loaded at: ${page.url()}`);
}

// ─── Step 2: Search for account number ────────────────────────────────────────
// The account number could be in either the "Billing Account" (#mat-input-0)
// or "Utility Account" (#mat-input-1) Angular Material autocomplete dropdown.
// We try both and select whichever one has a matching suggestion.
async function searchForAccount(acctNum) {
    const page = browserHelper.page;
    debug(`[${acctNum}] Searching for account...`);

    // Clear both inputs first
    await clearMatInput(page, '#mat-input-0');
    await clearMatInput(page, '#mat-input-1');

    // Try Billing Account first (#mat-input-0), then Utility Account (#mat-input-1)
    let found = await tryMatAutocomplete(page, acctNum, '#mat-input-0', 'Billing Account');
    if (!found) {
        found = await tryMatAutocomplete(page, acctNum, '#mat-input-1', 'Utility Account');
    }

    if (!found) {
        throw new Error(`Account "${acctNum}" not found in Billing or Utility Account dropdowns`);
    }

    // Click the Search button
    debug(`[${acctNum}] Clicking Search...`);
    const searchResponsePromise = page.waitForResponse(
        res => res.url().includes('azure-api.net/Account/History') && res.status() === 200,
        { timeout: 30000 }
    ).catch(() => null);

    await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('button')];
        const searchBtn = buttons.find(b => b.textContent.trim() === 'Search');
        if (searchBtn) searchBtn.click();
    });

    // Wait for the AG Grid data to load via the API
    const searchResponse = await searchResponsePromise;
    if (searchResponse) {
        debug(`[${acctNum}] Search API responded`);
    } else {
        debug(`[${acctNum}] WARNING: Search API did not respond within timeout`);
    }
    await randomSleepDuration(debug, 2, 4);

    // Wait for AG Grid rows to appear.
    // Since we force-reload the page each time, there should be no stale rows.
    await page.waitForSelector('.ag-row', { timeout: 30000 });
    await sleep(1000); // let AG Grid finish rendering
    debug(`[${acctNum}] Search results loaded`);
}

// Clear an Angular Material input using keyboard-level events.
// DOM-level clearing (input.value = '') does NOT reset Angular's FormControl,
// which causes stale values to persist and corrupt subsequent searches.
// Using Ctrl+A → Backspace sends native keyboard events that Angular picks up.
async function clearMatInput(page, selector) {
    const exists = await page.$(selector);
    if (!exists) return;
    await page.click(selector);
    await page.keyboard.down('Control');
    await page.keyboard.press('a');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await sleep(200);
}

// Try typing the account number into an Angular Material autocomplete input
// and clicking the matching mat-option if one appears.
// Returns true if the account was found and selected.
async function tryMatAutocomplete(page, acctNum, inputSelector, label) {
    debug(`[${acctNum}] Trying ${label} (${inputSelector})...`);

    // Click the input to focus it, then clear using keyboard events
    // (DOM-level clearing doesn't reset Angular's FormControl)
    await page.click(inputSelector);
    await sleep(300);
    await page.keyboard.down('Control');
    await page.keyboard.press('a');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await sleep(300);

    // Type the account number character by character to trigger Angular's autocomplete
    await page.type(inputSelector, acctNum, { delay: 60 });
    await sleep(1500); // Wait for autocomplete panel to appear

    // Check if a mat-option appeared that matches our account number.
    // IMPORTANT: Only click an option that actually contains the target account number.
    // Never blindly click a single option — it could be for a different account (e.g.
    // typing "0000334760" might surface "0000352172" as the only partial match on "000").
    const matched = await page.evaluate((targetAcctNum) => {
        const options = [...document.querySelectorAll('mat-option')];
        const visibleOptions = options.filter(o => o.offsetWidth > 0 && o.offsetHeight > 0);

        // Only click an option whose text contains the target account number
        const match = visibleOptions.find(o => o.textContent.trim().includes(targetAcctNum));
        if (match) {
            match.click();
            return { found: true, text: match.textContent.trim() };
        }

        return { found: false, available: visibleOptions.map(o => o.textContent.trim()) };
    }, acctNum);

    if (matched.found) {
        debug(`[${acctNum}] Found in ${label}: "${matched.text}"`);
        await sleep(500); // let Angular process the selection
        return true;
    }

    debug(`[${acctNum}] Not found in ${label}. Available: ${JSON.stringify(matched.available || [])}`);

    // Close any open autocomplete panel first, then clear the input
    await page.keyboard.press('Escape');
    await sleep(200);
    await clearMatInput(page, inputSelector);
    await sleep(300);

    return false;
}

// ─── Step 3: Download the most recent bill ────────────────────────────────────
// The AG Grid table contains Bill rows with engieStatementId in the row data.
// The PDF icon triggers GET /Reports/ViewStatement/{engieStatementId}.
// We extract the statement ID from AG Grid's row data and fetch the PDF directly.
async function downloadMostRecentBill(acctNum) {
    const page = browserHelper.page;
    debug(`[${acctNum}] Looking for most recent bill in AG Grid...`);

    // Extract the first Bill row's data from AG Grid
    const billData = await page.evaluate(() => {
        const rows = document.querySelectorAll('.ag-row');
        for (const row of rows) {
            const comp = row.__agComponent;
            if (!comp || !comp.rowNode || !comp.rowNode.data) continue;
            const data = comp.rowNode.data;
            if (data.type !== 'Bill') continue;
            return {
                engieStatementId: data.engieStatementId,
                engieAccountId: data.engieAccountId,
                billingAccountNumber: data.billingAccountNumber,
                utilityAccountNumber: data.utilityAccountNumber,
                issueDate: data.issueDate,
                transactionDate: data.transactionDate,
                transactionPeriodFrom: data.transactionPeriodFrom,
                transactionPeriodTo: data.transactionPeriodTo,
                statementNumber: data.statementNumber,
            };
        }
        return null;
    });

    if (!billData) {
        throw new Error(`No Bill rows found in AG Grid results for account ${acctNum}`);
    }

    debug(`[${acctNum}] Found bill: statementId=${billData.engieStatementId}, issued=${billData.issueDate}, billingAcct=${billData.billingAccountNumber}, utilityAcct=${billData.utilityAccountNumber}`);

    // Verify the AG Grid result actually relates to the account we searched for.
    // The row data may have the account number in billingAccountNumber or utilityAccountNumber,
    // or it may be null (utility accounts often show as null in the row data).
    // Log a warning if we can positively confirm a mismatch.
    if (billData.billingAccountNumber && billData.utilityAccountNumber
        && billData.billingAccountNumber !== acctNum && billData.utilityAccountNumber !== acctNum) {
        debug(`[${acctNum}] WARNING: AG Grid row doesn't match searched account! billing=${billData.billingAccountNumber}, utility=${billData.utilityAccountNumber}`);
    }

    // Parse the issue date for the filename
    const billingDate = parseDateToYYYYMMDD(billData.issueDate || billData.transactionDate);
    debug(`[${acctNum}] Billing date: ${billingDate}`);

    // The PDF icon click triggers the Angular app to call
    // GET https://engieportal.azure-api.net/Reports/ViewStatement/{engieStatementId}
    // with a Bearer token from MSAL. The Angular app handles auth internally (Zone.js
    // wraps XHR so we can't monkey-patch it). We use CDP Network.getResponseBody to
    // capture the response after the Angular app makes the request.
    debug(`[${acctNum}] Setting up CDP response capture for ViewStatement...`);
    const pdfBuffer = await downloadPdfViaCDP(page, acctNum, billData.engieStatementId);

    if (!pdfBuffer || pdfBuffer.length < 500) {
        throw new Error(`PDF too small or empty (${pdfBuffer?.length || 0} bytes) for account ${acctNum}`);
    }

    // Save the PDF
    const cleanAcctNum = acctNum.replace(/\s+/g, '-');
    const targetFileName = `${vendor}_${cleanAcctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${acctNum}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
}

// Download PDF by intercepting at the JavaScript level.
// Chrome inspection revealed: Angular fetches the PDF as a blob, calls
// URL.createObjectURL(blob), then window.open(blobUrl, '_blank').
// We monkey-patch URL.createObjectURL to capture the blob, read it via
// FileReader, and return the base64 data. This avoids all CDP issues.
async function downloadPdfViaCDP(page, acctNum, engieStatementId) {
    debug(`[${acctNum}] Installing blob interceptor...`);

    // Step 1: Install monkey-patches BEFORE clicking the icon.
    // Patch URL.createObjectURL to capture the PDF blob and read it as base64.
    // Also suppress window.open so no new tab opens.
    await page.evaluate(() => {
        window.__pdfCaptureResult = null;
        window.__pdfCaptureError = null;
        window.__pdfCaptureReady = false;

        // Intercept URL.createObjectURL
        if (!window.__origCreateObjectURL) {
            window.__origCreateObjectURL = URL.createObjectURL.bind(URL);
        }
        URL.createObjectURL = function(blob) {
            const url = window.__origCreateObjectURL(blob);
            if (blob && blob.type === 'application/pdf') {
                // Read the blob as base64
                const reader = new FileReader();
                reader.onload = function() {
                    // result is "data:application/pdf;base64,XXXX..."
                    const base64 = reader.result.split(',')[1];
                    window.__pdfCaptureResult = { base64, size: blob.size, type: blob.type };
                    window.__pdfCaptureReady = true;
                };
                reader.onerror = function() {
                    window.__pdfCaptureError = 'FileReader error: ' + reader.error;
                    window.__pdfCaptureReady = true;
                };
                reader.readAsDataURL(blob);
            }
            return url;
        };

        // Suppress window.open so the blob tab doesn't open
        if (!window.__origWindowOpen) {
            window.__origWindowOpen = window.open;
        }
        window.open = function(url) {
            if (url && typeof url === 'string' && url.startsWith('blob:')) {
                // Suppress blob tab — we've already captured the data
                return null;
            }
            return window.__origWindowOpen.apply(this, arguments);
        };
    });

    // Step 2: Click the picture_as_pdf icon
    debug(`[${acctNum}] Clicking PDF download icon...`);
    const clicked = await page.evaluate(() => {
        const icons = [...document.querySelectorAll('.ag-row i.material-icons')];
        const pdfIcon = icons.find(i => i.textContent.trim() === 'picture_as_pdf');
        if (pdfIcon) {
            pdfIcon.closest('.btn-simple').click();
            return true;
        }
        return false;
    });

    if (!clicked) {
        throw new Error(`[${acctNum}] No picture_as_pdf icon found in AG Grid rows`);
    }

    // Step 3: Poll for the blob capture to complete (FileReader is async)
    debug(`[${acctNum}] Waiting for blob capture...`);
    const result = await page.waitForFunction(() => window.__pdfCaptureReady === true, {
        timeout: 60000,
        polling: 200,
    });

    // Step 4: Retrieve the captured base64 data
    const capture = await page.evaluate(() => {
        const r = {
            result: window.__pdfCaptureResult,
            error: window.__pdfCaptureError,
        };
        // Clean up
        window.__pdfCaptureResult = null;
        window.__pdfCaptureError = null;
        window.__pdfCaptureReady = false;
        // Restore originals
        if (window.__origCreateObjectURL) {
            URL.createObjectURL = window.__origCreateObjectURL;
            delete window.__origCreateObjectURL;
        }
        if (window.__origWindowOpen) {
            window.open = window.__origWindowOpen;
            delete window.__origWindowOpen;
        }
        return r;
    });

    if (capture.error) {
        throw new Error(`[${acctNum}] Blob capture failed: ${capture.error}`);
    }

    if (!capture.result || !capture.result.base64) {
        throw new Error(`[${acctNum}] Blob capture returned no data`);
    }

    debug(`[${acctNum}] Captured PDF blob: ${capture.result.size} bytes, type=${capture.result.type}`);
    return Buffer.from(capture.result.base64, 'base64');
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Parse an ISO date string (e.g. "2026-03-03T00:00:00") to YYYYMMDD
function parseDateToYYYYMMDD(dateStr) {
    if (!dateStr) return formatDateToYYYYMMDD(new Date());

    // ISO format: "2026-03-03T00:00:00"
    const isoMatch = dateStr.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;
    }

    // MM/DD/YYYY format
    const usMatch = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (usMatch) {
        return `${usMatch[3]}${usMatch[1].padStart(2, '0')}${usMatch[2].padStart(2, '0')}`;
    }

    // Fallback: try Date constructor
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
        return formatDateToYYYYMMDD(d);
    }

    return formatDateToYYYYMMDD(new Date());
}

function formatDateToYYYYMMDD(date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

main();
