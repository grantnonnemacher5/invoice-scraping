require("dotenv").config();
const debug = require('debug')('ep-scraper:peoplesgas');
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');
const fs = require('fs');

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    getAccounts,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Configuration ───────────────────────────────────────────────────────────

const ACCOUNTS_PAGE_URL = 'https://www.peoplesgasdelivery.com/secure/auth/l/acct/summary_accounts.aspx';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: 'https://login.wecenergygroup.com/84e7e01a-f85a-4cb6-befb-42089b669b88/oauth2/v2.0/authorize?p=b2c_1a_ya_signup_signin&brand=peoplesgasdelivery&client_id=dc024f51-6409-4a48-a19b-43f2008802df&grant_type=authorization_code&id_token=code&profile=profile_&redirect_uri=https%3A%2F%2Fwww.peoplesgasdelivery.com%2Foauth%2Fclient%2Fredirect&response_type=code&scope=https%3A%2F%2Flogin.we-energies.com%2Ff5apmazureb2c%2Fuser_impersonation&state=5rTNjlzUPVuw8GsSPeO9kLA#Bookmark',
    usernameSelector: "input[name*='Sign in name']",
    passwordSelector: "input[name*='Password']",
    loginButtonSelector: 'button#next',
    loginSuccessSelector: 'li#accountLink',
    badCredentialsSelector: ".errors-container p",
    invalidFormDataEntered: ".email-errors-container p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

// Multiple fallback selectors for critical elements — if the site changes one,
// we still have alternatives to try.
const SELECTORS = {
    // "Back to accounts list" link — the #1 failure point
    selectAccounts: [
        'a[href*="summary_accounts.aspx"]',
        'a[href*="summary_accounts"]',
        'a[href*="SummaryAccounts"]',
        'a[href*="/acct/summary"]',
        '#lnkAccounts',
        'a#accountLink',
        'li#accountLink a',
        'a[title*="Account"]',
        'a[title*="account"]',
    ],
    // Account rows on the accounts list page
    accountRow: [
        '.selectableRow',
        'tr.selectableRow',
        '.account-row',
        'tr[class*="selectable"]',
    ],
    // Submit/select button within an account row (uses INDEX placeholder)
    accountRowChild: [
        '.selectableRow:nth-child(___IDX___) input[type="submit"]',
        'tr.selectableRow:nth-child(___IDX___) input[type="submit"]',
        '.selectableRow:nth-child(___IDX___) button[type="submit"]',
        '.selectableRow:nth-child(___IDX___) a[id*="lnkAcct"]',
    ],
    // Items per page dropdown
    itemsPerPage: [
        'select[name*="resultsPerPage"]',
        'select[id*="resultsPerPage"]',
        'select[name*="ResultsPerPage"]',
    ],
    // "Next page" link
    nextPage: [
        'a.pagerForward',
        'a[class*="pagerForward"]',
        'a[title="Next"]',
        'a[aria-label="Next"]',
    ],
    // Last bill date
    lastBillDate: [
        '[id*="tdLastBillDate"] span',
        '[id*="LastBillDate"] span',
        '[id*="lastBillDate"]',
        'span[id*="BillDate"]',
    ],
    // View/download bill
    viewBill: [
        'a[href*="BillPdf?billid"]',
        'a[href*="BillPdf"]',
        'a[href*="billpdf"]',
        'a[href*="ViewBill"]',
        'a[id*="lnkViewBill"]',
    ],
    // Total accounts count label
    totalAccountsNumber: [
        '[id*="lblResultList"]',
        '[id*="ResultList"]',
        'span[class*="result"]',
    ],
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********'];
const MAX_RETRIES = 2;

// ─── Utility helpers ─────────────────────────────────────────────────────────

/**
 * Try multiple selectors, return the first one that matches an element on page.
 * Returns { selector, element } or null.
 */
async function findFirstMatch(page, selectorList) {
    for (const sel of selectorList) {
        try {
            const el = await page.$(sel);
            if (el) return { selector: sel, element: el };
        } catch (_) { /* selector may be invalid, skip */ }
    }
    return null;
}

/**
 * Wait for any of the given selectors to appear (with timeout).
 * Returns the matched selector string, or null.
 */
async function waitForAnySelector(page, selectorList, timeout = 30000) {
    const combined = selectorList.join(', ');
    try {
        await page.waitForSelector(combined, { visible: true, timeout });
        // now figure out which one matched
        return await findFirstMatch(page, selectorList);
    } catch (_) {
        return null;
    }
}

/**
 * Safe click + waitForNavigation. Handles the common race where navigation
 * might not trigger (e.g. SPA partial update).
 */
async function safeClickAndNavigate(page, selector, waitOpts = { waitUntil: 'networkidle0' }) {
    try {
        await Promise.all([
            page.waitForNavigation({ ...waitOpts, timeout: 60000 }),
            page.evaluate((sel) => {
                const el = document.querySelector(sel);
                if (el) el.click();
                else throw new Error(`safeClickAndNavigate: element not found for "${sel}"`);
            }, selector),
        ]);
    } catch (err) {
        // If navigation times out but the page actually updated, that's ok
        if (err.message && err.message.match(/timeout/i)) {
            debug(`safeClickAndNavigate: navigation timeout after clicking "${selector}" — continuing`);
        } else {
            throw err;
        }
    }
}

/**
 * Navigate back to the accounts list page. Uses selector click first,
 * falls back to direct URL navigation.
 */
async function navigateToAccountsList(page) {
    // Strategy 1: click an "accounts" link on the current page
    const match = await findFirstMatch(page, SELECTORS.selectAccounts);
    if (match) {
        debug(`Navigating back to accounts list via selector: ${match.selector}`);
        try {
            await safeClickAndNavigate(page, match.selector);
            await randomSleepDuration(debug, 1, 3);
            return true;
        } catch (err) {
            debug(`Click-based navigation failed: ${err.message} — falling back to URL`);
        }
    }

    // Strategy 2: direct URL navigation
    debug(`Navigating to accounts list via URL: ${ACCOUNTS_PAGE_URL}`);
    try {
        await page.goto(ACCOUNTS_PAGE_URL, { waitUntil: 'networkidle0', timeout: 60000 });
        await randomSleepDuration(debug, 1, 3);
        return true;
    } catch (err) {
        debug(`URL-based navigation to accounts list failed: ${err.message}`);
    }

    // Strategy 3: browser back
    debug('Attempting browser back navigation...');
    try {
        await page.goBack({ waitUntil: 'networkidle0', timeout: 30000 });
        await randomSleepDuration(debug, 1, 3);
        return true;
    } catch (err) {
        debug(`Browser back navigation failed: ${err.message}`);
    }

    return false;
}

/**
 * Try to set "items per page" to 50 to reduce pagination.
 * Non-fatal if it fails (single-account logins won't have this dropdown).
 */
async function trySetItemsPerPage(page) {
    const match = await findFirstMatch(page, SELECTORS.itemsPerPage);
    if (!match) {
        debug('Items-per-page dropdown not found — may be single-account login');
        return false;
    }
    try {
        debug(`Setting items per page to 50 via: ${match.selector}`);
        await Promise.all([
            page.select(match.selector, '50'),
            page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 }),
        ]);
        return true;
    } catch (err) {
        debug(`Failed to set items per page: ${err.message}`);
        return false;
    }
}

/**
 * Retry wrapper — retries `fn` up to `retries` times with a delay between attempts.
 */
async function withRetry(fn, label, retries = MAX_RETRIES) {
    let lastErr;
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            if (attempt <= retries) {
                debug(`[RETRY ${attempt}/${retries}] ${label}: ${err.message}`);
                await randomSleepDuration(debug, 3, 8);
            }
        }
    }
    throw lastErr;
}

// ─── Main flow ───────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(77, { EXCLUDED_USERNAMES });
    debug(`Found ${uniqueAccounts.length} unique logins to process`);

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        const baseError = {
            utility_company_scraper_id: 51,
            online_access_username: loginDetails.online_access_username,
        };

        debug(`\n\n START: ===== ${vendor} | ${loginDetails.online_access_username} =====`);

        try {
            await withRetry(async () => {
                await browserHelper.logIn(loginDetails);
            }, `Login ${loginDetails.online_access_username}`, 1);

            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scraping account:", loginDetails.online_access_username, err.message || err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Scraping logic ──────────────────────────────────────────────────────────

async function scrapeGlobalAccount(page, account) {
    await randomSleepDuration(debug, 5, 15);

    debug(`[${loginDetails.online_access_username}] Current URL after login: ${page.url()}`);

    // Determine if we're on a multi-account dashboard or a single-account page
    const accountRowMatch = await findFirstMatch(page, SELECTORS.accountRow);
    const hasMultipleAccounts = !!accountRowMatch;

    if (hasMultipleAccounts) {
        debug(`[${loginDetails.online_access_username}] Multi-account dashboard detected`);

        // Try to set 50 items per page
        await trySetItemsPerPage(page);
        await randomSleepDuration(debug, 1, 3);

        // Scrape first page
        const totalPages = await getTotalPagesCount(page);
        debug(`[${loginDetails.online_access_username}] Total pages: ${totalPages}`);

        let pageIndex = 1;
        await scrapeAccountsFromPage(page, account.acct_nums, pageIndex, totalPages);

        // Scrape subsequent pages
        let nextMatch = await findFirstMatch(page, SELECTORS.nextPage);
        while (nextMatch) {
            pageIndex++;
            debug(`[${loginDetails.online_access_username}][page ${pageIndex}/${totalPages}] Navigating to next page...`);
            try {
                await safeClickAndNavigate(page, nextMatch.selector);
                await randomSleepDuration(debug, 2, 5);
                await scrapeAccountsFromPage(page, account.acct_nums, pageIndex, totalPages);
            } catch (err) {
                debug(`[${loginDetails.online_access_username}][page ${pageIndex}] Failed to navigate to next page: ${err.message}`);
                break;
            }
            nextMatch = await findFirstMatch(page, SELECTORS.nextPage);
        }
    } else {
        // Single account — scrape directly
        debug(`[${loginDetails.online_access_username}] Single-account page detected`);
        await scrapeAccount(page, account.acct_nums[0]);
    }
}

async function getTotalPagesCount(page) {
    const match = await findFirstMatch(page, SELECTORS.totalAccountsNumber);
    if (!match) {
        debug(`[${loginDetails.online_access_username}] Could not find total accounts label`);
        return "unknown";
    }
    try {
        const text = await page.evaluate(el => el?.innerText, match.element);
        const totalAccountsCount = Number(text?.split('of')[1]?.replace(/account(.*)$/i, '').trim());
        if (isNaN(totalAccountsCount)) {
            debug(`[${loginDetails.online_access_username}] Could not parse total accounts from: "${text}"`);
            return "unknown";
        }
        const pages = Math.ceil(totalAccountsCount / 50);
        debug(`[${loginDetails.online_access_username}] Found ${totalAccountsCount} accounts (${pages} pages)`);
        return pages;
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] Error getting total pages: ${err.message}`);
        return "unknown";
    }
}

async function scrapeAccountsFromPage(page, acctNums, pageIndex, totalPages) {
    await randomSleepDuration(debug, 1, 3);

    const accountRowMatch = await findFirstMatch(page, SELECTORS.accountRow);
    if (!accountRowMatch) {
        debug(`[${loginDetails.online_access_username}][page ${pageIndex}/${totalPages}] No account rows found on this page`);
        return;
    }

    const accountsRows = await page.$$(accountRowMatch.selector);
    const rowCount = accountsRows.length;
    debug(`[${loginDetails.online_access_username}][page ${pageIndex}/${totalPages}] Found ${rowCount} account rows`);

    for (let i = 0; i < rowCount; i++) {
        const rowNum = i + 1;

        try {
            // Re-query rows each iteration (DOM may have changed after navigation)
            const currentRows = await page.$$(accountRowMatch.selector);
            if (i >= currentRows.length) {
                debug(`[page ${pageIndex}] Row ${rowNum} no longer exists (only ${currentRows.length} rows) — stopping page`);
                break;
            }

            // Find the submit button inside the row — this is what we need to
            // both read the account number from AND click to navigate.
            let accountNumber = null;
            let clickSelector = null;
            for (const template of SELECTORS.accountRowChild) {
                const childSel = template.replace('___IDX___', String(rowNum));
                const childEl = await page.$(childSel);
                if (childEl) {
                    accountNumber = await page.evaluate(el => el.value || el.textContent?.trim(), childEl);
                    if (accountNumber) {
                        clickSelector = childSel;
                        break;
                    }
                }
            }

            if (!accountNumber || !clickSelector) {
                debug(`[page ${pageIndex}] Row ${rowNum}/${rowCount}: Could not extract account number / submit button — skipping`);
                continue;
            }

            // Only scrape accounts we care about (if acctNums filter provided)
            if (acctNums && acctNums.length > 0 && !acctNums.includes(accountNumber)) {
                debug(`[page ${pageIndex}] Row ${rowNum}/${rowCount}: Account ${accountNumber} not in target list — skipping`);
                continue;
            }

            debug(`[page ${pageIndex}] Row ${rowNum}/${rowCount}: Scraping account ${accountNumber} (clicking: ${clickSelector})...`);

            // Click the submit button inside the row — NOT the row container,
            // which doesn't trigger the form submission / navigation.
            await safeClickAndNavigate(page, clickSelector);
            await randomSleepDuration(debug, 1, 3);

            // Scrape the account's bill
            await scrapeAccount(page, accountNumber);

            debug(`[page ${pageIndex}] Row ${rowNum}/${rowCount}: Done with ${accountNumber} — navigating back`);

            // Navigate back to accounts list
            const navSuccess = await navigateToAccountsList(page);
            if (!navSuccess) {
                debug(`[page ${pageIndex}] CRITICAL: Could not navigate back to accounts list — aborting page`);
                return;
            }

            // Re-set items per page (navigation back may reset it)
            await trySetItemsPerPage(page);
            await randomSleepDuration(debug, 1, 3);

            // If we were on a later page, we need to re-navigate forward
            // This is handled by re-paging if necessary
            if (pageIndex > 1) {
                debug(`[page ${pageIndex}] Re-navigating to page ${pageIndex}...`);
                const renavigated = await reNavigateToPage(page, pageIndex);
                if (!renavigated) {
                    debug(`[page ${pageIndex}] Could not re-navigate to page ${pageIndex} — continuing from current state`);
                }
            }

        } catch (err) {
            debug(`[page ${pageIndex}] Row ${rowNum}/${rowCount}: ERROR: ${err.message}`);
            // Try to recover by going back to accounts list
            try {
                await navigateToAccountsList(page);
                await trySetItemsPerPage(page);
                if (pageIndex > 1) await reNavigateToPage(page, pageIndex);
            } catch (recoverErr) {
                debug(`[page ${pageIndex}] Recovery failed: ${recoverErr.message} — aborting page`);
                return;
            }
        }
    }
}

/**
 * Re-navigate to a specific page number by clicking "next" repeatedly.
 */
async function reNavigateToPage(page, targetPage) {
    for (let p = 1; p < targetPage; p++) {
        const nextMatch = await findFirstMatch(page, SELECTORS.nextPage);
        if (!nextMatch) {
            debug(`reNavigateToPage: no "next" button found at page ${p}, wanted page ${targetPage}`);
            return false;
        }
        await safeClickAndNavigate(page, nextMatch.selector);
        await randomSleepDuration(debug, 1, 2);
    }
    return true;
}

async function scrapeAccount(page, accountNumber) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    debug(`[${accountNumber}] Scraping account...`);

    // Wait briefly for the account detail page to settle
    await randomSleepDuration(debug, 1, 3);

    // Find the view bill button
    const billMatch = await waitForAnySelector(page, SELECTORS.viewBill, 15000);
    if (!billMatch) {
        debug(`[${accountNumber}] No "View Bill" link found — no invoices for this account`);
        return;
    }

    // Get invoice date
    let formattedInvoiceDate = null;
    const dateMatch = await findFirstMatch(page, SELECTORS.lastBillDate);
    if (dateMatch) {
        try {
            const invoiceDate = await page.evaluate(el => el?.textContent?.trim(), dateMatch.element);
            formattedInvoiceDate = formatInvoiceDate(invoiceDate);
        } catch (err) {
            debug(`[${accountNumber}] Error reading invoice date: ${err.message}`);
        }
    }

    if (!formattedInvoiceDate) {
        debug(`[${accountNumber}] No invoice date found — skipping`);
        return;
    }

    debug(`[${accountNumber}] Invoice date: ${formattedInvoiceDate}`);

    // ── Strategy: extract the bill URL, then fetch the PDF via the page's
    //    authenticated session and write the buffer directly to disk.
    //    This avoids Chrome's built-in PDF viewer which, in headful mode,
    //    renders the PDF inline instead of downloading it. ──

    // Get the bill URL from the href attribute
    let billUrl;
    try {
        billUrl = await billMatch.element.evaluate(el => el.href);
        debug(`[${accountNumber}] Bill URL: ${billUrl}`);
    } catch (err) {
        debug(`[${accountNumber}] Could not read bill href: ${err.message}`);
        return;
    }

    if (!billUrl) {
        debug(`[${accountNumber}] Bill URL is empty — skipping`);
        return;
    }

    // Fetch the PDF using the page's authenticated session (cookies etc.)
    // via an in-page fetch(), then transfer the binary data back to Node.
    let pdfBase64;
    let invoiceFileNameFromServer;
    try {
        const result = await page.evaluate(async (url) => {
            const resp = await fetch(url, { credentials: 'include' });
            if (!resp.ok) {
                return { error: `HTTP ${resp.status} ${resp.statusText}` };
            }

            // Try to get filename from Content-Disposition header
            const disposition = resp.headers.get('content-disposition') || '';
            let filename = '';
            if (disposition.includes('filename=')) {
                filename = disposition.split('filename=')[1]?.replace(/"/g, '').trim() || '';
            }

            // Read body as base64 so we can transfer it back to Node
            const blob = await resp.blob();
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve({
                    data: reader.result.split(',')[1], // strip "data:...;base64," prefix
                    filename,
                    contentType: resp.headers.get('content-type') || '',
                });
                reader.onerror = reject;
                reader.readAsDataURL(blob);
            });
        }, billUrl);

        if (result.error) {
            debug(`[${accountNumber}] PDF fetch failed: ${result.error}`);
            return;
        }

        pdfBase64 = result.data;
        invoiceFileNameFromServer = result.filename || '';
        debug(`[${accountNumber}] Fetched PDF (${Math.round(pdfBase64.length * 0.75 / 1024)} KB), server filename: "${invoiceFileNameFromServer}", content-type: ${result.contentType}`);

    } catch (err) {
        debug(`[${accountNumber}] PDF fetch/intercept error: ${err.message}`);
        return;
    }

    // Build a fallback filename if the server didn't give us one
    if (!invoiceFileNameFromServer) {
        try {
            const urlObj = new URL(billUrl);
            const billId = urlObj.searchParams.get('billid') || urlObj.searchParams.get('billId') || 'unknown';
            invoiceFileNameFromServer = `bill${billId}.pdf`;
        } catch (_) {
            invoiceFileNameFromServer = `bill_unknown.pdf`;
        }
        debug(`[${accountNumber}] Using fallback filename: ${invoiceFileNameFromServer}`);
    }

    const invoiceNumber = invoiceFileNameFromServer.replace(/bill|\.pdf/gi, '').trim();
    const targetBillFileName = `${vendor}_${accountNumber}_${formattedInvoiceDate}_${invoiceNumber}.pdf`;
    const targetPath = path.join(browserHelper.__downloadPath, targetBillFileName);

    debug(`[${accountNumber}] Saving as: ${targetBillFileName}`);

    // Write the PDF buffer directly to disk — no reliance on Chrome downloads
    try {
        const pdfBuffer = Buffer.from(pdfBase64, 'base64');
        fs.writeFileSync(targetPath, pdfBuffer);
        debug(`[${accountNumber}] Download complete: ${targetBillFileName} (${Math.round(pdfBuffer.length / 1024)} KB)`);
    } catch (err) {
        debug(`[${accountNumber}] File write error: ${err.message}`);
    }

    await randomSleepDuration(debug, 1, 3);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatInvoiceDate(invoiceDate) {
    if (!invoiceDate) return null;
    const cleaned = invoiceDate.trim();
    const parts = cleaned.split('/');
    if (parts.length !== 3) {
        debug(`formatInvoiceDate: invalid date format: "${invoiceDate}"`);
        return null;
    }
    const [month, day, year] = parts;
    // Handle 2-digit year
    let fullYear = year.trim();
    if (fullYear.length === 2) {
        fullYear = `20${fullYear}`;
    }
    return `${fullYear}${month.trim().padStart(2, '0')}${day.trim().padStart(2, '0')}`;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

main();
