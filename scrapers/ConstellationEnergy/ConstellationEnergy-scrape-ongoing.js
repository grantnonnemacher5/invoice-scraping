require("dotenv").config();
const debug = require('debug')('ep-scraper:constellationenergy');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
} = require("../../helpers/scraperHelpers");
const { DateTime } = require("luxon");
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 147 (from CSV / DB)
const UTILITY_COMPANY_ID = 147;
const SCRAPER_ID = 48;

// ─── Verified via Chrome inspection on 2026-03-20 ────────────────────────────
//
// Login flow  : Azure AD B2C via account.constellation.com/
// Billing URL : account.constellation.com/bills-and-payments/billing-history
// Filter flow :
//   1. Click [aria-label="Filter linked accounts"] (funnel icon, top-right)
//   2. Enter billing group in input[placeholder="Enter Billing group/customer number"]
//   3. Click "Save accounts filter" button
//   4. Click button[aria-haspopup="true"] to open accounts dropdown
//   5. Click the <li> whose text matches the billing group
//   6. Grid refreshes; first [role="row"] is the newest invoice
//   7. Row data (invoiceId, invoiceDate, hasDocument) read via React fiber
//   8. Click [aria-label="Download PDF of invoice"] on first row;
//      intercept XHR GET to /Invoice/{invoiceId}/Document via waitForResponse

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: "https://account.constellation.com/",
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: ["button.btn-login", "button#next"],
    // a[href*="bills-and-payments"] is always present in the nav after a successful login
    loginSuccessSelector: 'a[href*="bills-and-payments"]',
    badCredentialsSelector: ".error.itemLevel p, .error-pageLevel p",
    invalidFormDataEntered: ".error.itemLevel p",
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const BILLING_HISTORY_URL = "https://account.constellation.com/bills-and-payments/billing-history";

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeAccountGroup(browserHelper.page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts that share one login ────────────────────────────────
async function scrapeAccountGroup(page, loginAccount) {
    const accounts = await db("utility_accounts")
        .where("utility_company_id", UTILITY_COMPANY_ID)
        .where("online_access_username", loginAccount.online_access_username)
        .where("status", "Active")
        .where("latest_invoice_date", "<", new Date(Date.now() - 86400000 * 28))
        .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

    debug(`[${loginAccount.online_access_username}] ${accounts.length} accounts to process`);

    // Build a map: billingGroupId -> [acct, acct, ...]
    // Accounts that share a billing group share the same invoice PDF.
    const billingGroupMap = {};
    for (const acct of accounts) {
        const billingGroup = extractBillingGroup(acct.locating_instructions);
        if (!billingGroup) {
            debug(`[${loginAccount.online_access_username}][${acct.acct_num}] Cannot extract billing group from: "${acct.locating_instructions}" — skipping`);
            continue;
        }
        if (!billingGroupMap[billingGroup]) billingGroupMap[billingGroup] = [];
        billingGroupMap[billingGroup].push(acct);
    }

    const uniqueGroups = Object.keys(billingGroupMap);
    debug(`[${loginAccount.online_access_username}] ${uniqueGroups.length} unique billing groups: ${uniqueGroups.join(', ')}`);

    // Navigate once to billing history and activate the Invoices tab
    await navigateToInvoicesTab(page, loginAccount.online_access_username);

    const entries = Object.entries(billingGroupMap);
    for (let i = 0; i < entries.length; i++) {
        const [billingGroup, acctList] = entries[i];
        debug(`[${loginAccount.online_access_username}][${billingGroup}] Processing (${acctList.length} account(s): ${acctList.map(a => a.acct_num).join(', ')})`);
        try {
            await downloadForBillingGroup(page, billingGroup, acctList, loginAccount.online_access_username);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}][${billingGroup}] Error:`, err);
            await savePuppeteerError(
                { utility_company_scraper_id: SCRAPER_ID, online_access_username: loginAccount.online_access_username },
                err
            );
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Navigate to Billing History and click the Invoices tab ──────────────────
async function navigateToInvoicesTab(page, username) {
    debug(`[${username}] Navigating to billing history...`);

    await page.goto(BILLING_HISTORY_URL, { waitUntil: "domcontentloaded" });

    // Wait for tab bar to mount
    await page.waitForSelector('[role="tab"]', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    // Click the Invoices tab via evaluate (MUI tabs require JS click)
    await page.evaluate(() => {
        const tab = Array.from(document.querySelectorAll('[role="tab"]'))
            .find(el => el.textContent.trim() === 'Invoices');
        if (tab) tab.click();
    });

    // Wait until the Invoices tab reports aria-selected="true"
    await page.waitForFunction(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const invoicesTab = tabs.find(t => t.textContent.trim() === 'Invoices');
        return invoicesTab?.getAttribute('aria-selected') === 'true';
    }, { timeout: 15000 });

    // Wait for the MUI DataGrid to settle into any stable state — data loaded or
    // empty. We race two selectors so either outcome resolves immediately:
    //   [data-rowindex="0"]  → at least one invoice row rendered by the virtualiser
    //   .MuiDataGrid-overlay → the "no rows" overlay shown when the result is empty
    // If neither appears within the timeout we catch and continue anyway; the tab
    // is already confirmed selected and the subsequent steps handle missing rows.
    await Promise.race([
        page.waitForSelector('[data-rowindex="0"]', { timeout: 25000 }),
        page.waitForSelector('.MuiDataGrid-overlay', { timeout: 25000 }),
    ]).catch(() => {
        debug(`[${username}] Grid settled state not confirmed within timeout — proceeding`);
    });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}] Invoices tab loaded`);
}

// ─── Download the most recent invoice for one billing group ───────────────────
// Downloads the PDF once, then writes one copy per account that belongs to the group.
//
// For EVERY billing group the filter panel must be updated AND the dropdown option
// must be clicked — "Save accounts filter" alone only narrows the dropdown list;
// it does not refresh the DataGrid. Skipping the dropdown click causes the grid
// to remain on the previously-selected group, producing duplicate downloads.
async function downloadForBillingGroup(page, billingGroup, acctList, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    const FILTER_INPUT_SELECTOR = 'input[placeholder="Enter Billing group/customer number"]';

    // ── 1. Ensure filter sidebar is fully closed before opening it ────────────
    const isAlreadyOpen = await page.evaluate(
        (sel) => !!document.querySelector(sel),
        FILTER_INPUT_SELECTOR
    );
    if (isAlreadyOpen) {
        debug(`[${username}][${billingGroup}] Filter panel was already open — closing first`);
        await page.evaluate(() => {
            document.querySelector('[aria-label="Filter linked accounts"]').click();
        });
        await page.waitForFunction(
            (sel) => !document.querySelector(sel),
            { timeout: 15000 },
            FILTER_INPUT_SELECTOR
        ).catch(() => {});
        await randomSleepDuration(debug, 2, 3);
    }

    // ── 2. Open the "Filter linked accounts" panel ────────────────────────────
    debug(`[${username}][${billingGroup}] Opening account filter panel...`);
    await page.waitForSelector('[aria-label="Filter linked accounts"]', { timeout: 20000 });
    await page.evaluate(() => {
        document.querySelector('[aria-label="Filter linked accounts"]').click();
    });
    // Don't touch the input until it's confirmed visible
    await page.waitForSelector(FILTER_INPUT_SELECTOR, { visible: true, timeout: 20000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 3. Enter billing group via React-compatible native setter ─────────────
    debug(`[${username}][${billingGroup}] Entering billing group filter value...`);
    await page.evaluate((bg, sel) => {
        const input = document.querySelector(sel);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, bg);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, billingGroup, FILTER_INPUT_SELECTOR);
    await randomSleepDuration(debug, 2, 3);

    // ── 4. Click "Save accounts filter" and wait for sidebar to close ─────────
    const saved = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => b.textContent.trim() === 'Save accounts filter');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!saved) throw new Error(`[${username}][${billingGroup}] Could not find "Save accounts filter" button`);

    await page.waitForFunction(
        (sel) => !document.querySelector(sel),
        { timeout: 15000 },
        FILTER_INPUT_SELECTOR
    ).catch(() => {});
    await randomSleepDuration(debug, 2, 3);

    // ── 5. Open dropdown and click billing group option ────────────────────────
    // This step is required for EVERY billing group — clicking the dropdown item
    // is what triggers the DataGrid to refresh. "Save accounts filter" (step 4)
    // only narrows what appears in the dropdown; it does not update the grid.
    debug(`[${username}][${billingGroup}] Selecting from accounts dropdown...`);
    await page.waitForSelector('button[aria-haspopup="true"]', { timeout: 15000 });

    // Arm the response interceptor BEFORE clicking so we don't miss a fast response.
    const gridRefreshResponse = page.waitForResponse(
        res => res.url().includes('cep-api.constellation.com') && res.status() === 200,
        { timeout: 20000 }
    ).catch(() => null);

    await page.evaluate(() => {
        document.querySelector('button[aria-haspopup="true"]').click();
    });

    // Wait until the option is actually in the DOM before clicking
    await page.waitForFunction(
        (bg) => {
            const items = Array.from(document.querySelectorAll('li, [role="option"], [role="menuitem"]'));
            return items.some(el => el.textContent.trim() === bg);
        },
        { timeout: 15000 },
        billingGroup
    );
    await randomSleepDuration(debug, 1, 2);

    const selected = await page.evaluate((bg) => {
        const items = Array.from(document.querySelectorAll('li, [role="option"], [role="menuitem"]'));
        const target = items.find(el => el.textContent.trim() === bg);
        if (target) { target.click(); return true; }
        return false;
    }, billingGroup);
    if (!selected) throw new Error(`[${username}][${billingGroup}] Could not select billing group from dropdown`);

    // Wait for dropdown to close before reading the grid
    await page.waitForFunction(
        () => document.querySelectorAll('li[role="option"], li[role="menuitem"]').length === 0,
        { timeout: 12000 }
    ).catch(() => {});

    // ── 6. Wait for the DataGrid to reflect the filtered results ──────────────
    // Wait for the API response that reloads the grid (set up before the click
    // to avoid a race condition), then allow the React render to settle.
    await gridRefreshResponse;
    await randomSleepDuration(debug, 2, 3);

    // ── 7. Read first row data from React fiber ───────────────────────────────
    debug(`[${username}][${billingGroup}] Reading invoice rows...`);
    const rowData = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role="row"]'))
            .filter(r => !r.querySelector('[role="columnheader"]'));
        if (!rows.length) return null;

        const firstRow = rows[0];
        const fiberKey = Object.keys(firstRow).find(k => k.startsWith('__reactFiber'));
        if (!fiberKey) return null;

        // Require invoiceNumber to be defined — some wrapper components pass a
        // partial row prop (only invoiceId) and would cause a false-positive match.
        function getRowProps(fiber, depth = 0) {
            if (!fiber || depth > 25) return null;
            const row = fiber.memoizedProps?.row;
            if (row && typeof row === 'object' && row.invoiceNumber !== undefined) {
                return row;
            }
            return getRowProps(fiber.child, depth + 1) || getRowProps(fiber.sibling, depth + 1);
        }

        return getRowProps(firstRow[fiberKey]);
    });

    if (!rowData) {
        debug(`[${username}][${billingGroup}] No invoices found`);
        return;
    }

    if (!rowData.hasDocument) {
        debug(`[${username}][${billingGroup}] Invoice ${rowData.invoiceNumber} has no PDF document — skipping`);
        return;
    }

    debug(`[${username}][${billingGroup}] Most recent invoice: #${rowData.invoiceNumber}, date: ${rowData.invoiceDate}, id: ${rowData.invoiceId}`);

    // ── 8. Compute invoice date string ─────────────────────────────────────────
    const invoiceDate = rowData.invoiceDate
        ? DateTime.fromISO(rowData.invoiceDate).toFormat('yyyyMMdd')
        : 'unknown';

    // ── 9. Download PDF via in-page fetch with MSAL Bearer token ─────────────
    // The download button opens the PDF in a new tab, so response.buffer() fails
    // once that tab closes. Instead we fetch the PDF directly inside the page
    // context using the MSAL access token stored in sessionStorage — confirmed
    // working via Chrome inspection (200 OK, application/pdf).
    const downloadUrl = `https://cep-api.constellation.com/invoice/api/v1/Invoice/${rowData.invoiceId}/Document`;
    debug(`[${username}][${billingGroup}] Fetching PDF from ${downloadUrl}...`);

    let buffer;
    try {
        const base64 = await page.evaluate(async (url) => {
            // Extract the MSAL Bearer token from sessionStorage
            const tokenKey = Object.keys(sessionStorage).find(k => k.includes('-accesstoken-'));
            if (!tokenKey) throw new Error('MSAL access token not found in sessionStorage');
            const token = JSON.parse(sessionStorage.getItem(tokenKey)).secret;

            const res = await fetch(url, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            // Convert ArrayBuffer → base64 in chunks to avoid call-stack overflow on large PDFs
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, downloadUrl);

        buffer = Buffer.from(base64, 'base64');

        if (!buffer || buffer.length < 1000) {
            debug(`[${username}][${billingGroup}] Download buffer too small (${buffer?.length} bytes) — skipping`);
            return;
        }
    } catch (e) {
        debug(`[${username}][${billingGroup}] Download failed:`, e.message);
        throw e;
    }

    // ── 10. Write one copy per account number that maps to this billing group ──
    for (const acct of acctList) {
        const cleanAcctNum = acct.acct_num.replace(/[\/\\:\s]/g, '-');
        const targetFileName = `${vendor}_${cleanAcctNum}_${invoiceDate}.pdf`;
        const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
        await fs.writeFile(targetFilePath, buffer);
        debug(`[${username}][${billingGroup}][${acct.acct_num}] Saved: ${targetFileName} (${buffer.length} bytes)`);
    }
}

// ─── Extract billing group ID from locating_instructions ─────────────────────
// Handles all patterns seen in the CSV:
//   "…enter 7275790-22 in Billing group field…"   → 7275790-22
//   "…enter BG-311226 in Billing group field…"     → BG-311226
//   "…Located under customer number 7302697-11…"   → 7302697-11
//   "…under Customer #713836-88751…"               → 713836-88751
function extractBillingGroup(locatingInstructions) {
    if (!locatingInstructions) return null;

    // Pattern 1: "enter <ID> in Billing group"
    const bgMatch = locatingInstructions.match(/enter\s+([\w-]+)\s+in\s+Billing\s+group/i);
    if (bgMatch) return bgMatch[1];

    // Pattern 2: "customer number <ID>"
    const custMatch = locatingInstructions.match(/customer\s+(?:number|num)\s+([\w-]+)/i);
    if (custMatch) return custMatch[1];

    const bgMatchGeneric = locatingInstructions.match(/billing\s+group\s+([\w-]+)/i);
    if (bgMatchGeneric) return bgMatchGeneric[1];

    // Pattern 3: "Customer #<ID>"
    const hashMatch = locatingInstructions.match(/Customer\s+#([\w-]+)/i);
    if (hashMatch) return hashMatch[1];

    return null;
}

main();
