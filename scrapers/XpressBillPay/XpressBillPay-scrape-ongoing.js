require("dotenv").config()
const debug = require('debug')('ep-scraper:xpressbillpay');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const path = require("path");
const fs = require("fs").promises;

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-04-01 ────────────────────────────
//
// Platform: XpressBillPay (xpressbillpay.com) — AngularJS SPA with hash routing
// Auth: Email/password login (shared across all three utility companies below)
//   Login selectors: #email, #password, button.btn.btn-next
//   Success selector: a[href="#/bills"] (Accounts link in navbar)
//
// ─── Login retry note (2026-04-27) ───────────────────────────────────────────
// The login button's ng-click="login.login()" runs:
//   isValidData() → grecaptcha.ready().execute() → authenticate(token)
// On the FIRST programmatic click after page load, grecaptcha.execute() often
// resolves with a token the server immediately rejects as "Invalid request"
// (visible in the .alert-danger div bound to login.loginError). A second click
// triggers a fresh grecaptcha.execute() that almost always succeeds — which is
// why a manual click after the first failure advances the scraper.
// We wrap browserHelper.logIn() in loginWithRetry() to handle this transient
// case automatically by detecting the "Invalid request" message in the thrown
// "Bad credentials" error and retrying with a fresh browser context.
//
// Utility companies sharing this login (from XpressBillPay_account_data.csv):
//   1321 — City of Livingston (15 accounts, dashed format e.g. "1-10-08000-03")
//   1476 — City of Williams    (1 account, plain format "1420701")
//   1469 — City of Baker City  (2 accounts, plain format "646800011")
//
// Account number format: CSV may have dashes (stripped for site search).
//   e.g. "1-10-08000-03" → search "1100800003" → site displays "1100800003"
//
// Scrape flow:
//   1. Login → lands on #/bills (accounts page)
//   2. Type account number into input[placeholder="Search"] (char-by-char for Angular)
//   3. Expand vendor caret if accounts not visible:
//      - Single-account vendors auto-expand
//      - Multi-account vendors need angular.element().scope().$apply(toggleEntity)
//      - Caret CSS class (.up) can be STALE after search change — never rely on it
//   4. Find .account_number matching search, get .expanded_ebill_link href
//   5. Click View Bill → navigates to #/bills/{billId}
//   6. Extract bill info from Angular scope: bill.id, selectedStatement.billingPeriodEnd
//   7. Navigate same page to #/bills/{billId}/pdf via hash change → page.pdf()
//      MUST use same tab (not new tab) because auth is in sessionStorage (per-tab).
//      The /pdf route adds "pdf" class to <body>, CSS hides nav/payment/footer
//
// File naming: XpressBillPay_{accountNumber}_{YYYYMMDD}.pdf
//   Date from selectedStatement.billingPeriodEnd (Unix timestamp seconds)

const customPuppeteerLaunchOptions = {
    scraperId: 10, // TODO update this
    __clickUsingEvaluate: true,
    __useDefaultUserAgent: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false
}

let loginDetails = {
    loginUrl: 'https://www.xpressbillpay.com',
    usernameSelector: '#email',
    passwordSelector: '#password',
    loginButtonSelector: 'button.btn.btn-next',
    loginSuccessSelector: 'a[href="#/bills"]',
    badCredentialsSelector: '.alert-danger, .error-message, .login-error',
    invalidFormDataEntered: '.help-block',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    submitDelay: 20000  // bumped from 15000 — gives grecaptcha v3 more warm-up time before the first execute()
};

// Login retry tuning. The transient "Invalid request" failure mode comes from
// a stale/empty grecaptcha v3 token on the first execute(). Retrying with a
// fresh context (and therefore a fresh recaptcha session) clears it reliably.
const LOGIN_MAX_ATTEMPTS = 3;
const LOGIN_RETRY_DELAY_MS = 8000;
const LOGIN_TRANSIENT_ERROR_PATTERNS = [
    /invalid request/i,
    /please try again/i,
    /recaptcha/i,
];

const selectors = {
    // Accounts page
    accountsLink: 'a[href="#/bills"]',
    searchInput: 'input[placeholder="Search"]',
    // Vendor rows and expand buttons
    entityContainer: '.entity-container',
    caretButton: '.caret-lrg',
    totalAccountsButton: 'button',
    // Account details within expanded vendor
    billListRow: '.bill-list-row',
    accountNumber: '.account_number',
    viewBillLink: '.expanded_ebill_link',
    // Bill detail page
    pdfDownloadLink: 'a.pdf-download',
    noPdfClass: '.no-pdf',
    accountInfoHeader: '.pdf-detail-header',
    billingPeriodSelect: 'select',
    detailBox: '.detail-box',
    dueDateLabel: '.ng-binding',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// All three utility company IDs from the account data CSV
const UTILITY_COMPANY_IDS = [1321, 1476, 1469, 1885];

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // Gather accounts for all three utility companies
    let allUniqueAccounts = [];
    let allAcctNums = [];
    for (const utilityCompanyId of UTILITY_COMPANY_IDS) {
        const {uniqueAccounts, acctNums} = await getAccounts(utilityCompanyId);
        allUniqueAccounts.push(...uniqueAccounts);
        allAcctNums.push(...acctNums);
    }

    // Deduplicate by username+password (they all share the same login)
    const seen = new Set();
    const dedupedAccounts = [];
    for (const account of allUniqueAccounts) {
        const key = `${account.online_access_username}|${account.online_access_password}`;
        if (!seen.has(key)) {
            seen.add(key);
            dedupedAccounts.push(account);
        }
    }

    for (const account of dedupedAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 10,
            online_access_username: loginDetails.online_access_username,
        };
        try {
            await randomSleepDuration(debug, 15,25)
            await loginWithRetry(loginDetails);
            await randomSleepDuration(debug);
            await scrapeAllAccounts(browserHelper.page, account, allAcctNums);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err);
            debug("Error scraping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

/**
 * Wrap browserHelper.logIn with a retry loop that handles the transient
 * "Invalid request" failure caused by a stale/empty grecaptcha v3 token on
 * the first submit after page load.
 *
 * browserHelper.logIn watches loginDetails.badCredentialsSelector (which on
 * this site is .alert-danger / .error-message / .login-error) and throws
 * "Bad credentials | <message>" when it appears. For real bad credentials
 * this is correct, but XpressBillPay also surfaces the recaptcha-rejection
 * "Invalid request" through the same banner. We pattern-match the thrown
 * message: if it looks transient, we close the context and try again with
 * a fresh browser session (which gets a fresh recaptcha state).
 */
async function loginWithRetry(loginDetails) {
    let lastErr;
    for (let attempt = 1; attempt <= LOGIN_MAX_ATTEMPTS; attempt++) {
        debug(`[login] Attempt ${attempt} of ${LOGIN_MAX_ATTEMPTS} for ${loginDetails.online_access_username}`);
        try {
            await browserHelper.logIn(loginDetails);
            if (attempt > 1) {
                debug(`[login] ✓ Logged in on retry attempt ${attempt}`);
            }
            return;
        } catch (err) {
            lastErr = err;
            const msg = err && err.message ? err.message : String(err);
            const isTransient = LOGIN_TRANSIENT_ERROR_PATTERNS.some(rx => rx.test(msg));
            if (!isTransient) {
                debug(`[login] Non-transient error on attempt ${attempt}: ${msg}`);
                throw err;
            }
            if (attempt === LOGIN_MAX_ATTEMPTS) {
                debug(`[login] Transient error on final attempt ${attempt}, giving up: ${msg}`);
                throw err;
            }
            debug(`[login] Transient error on attempt ${attempt} (${msg}); resetting context and retrying after ${LOGIN_RETRY_DELAY_MS}ms`);
            try {
                await browserHelper.closeCurrentContext();
            } catch (closeErr) {
                debug(`[login] Error closing context before retry (continuing): ${closeErr && closeErr.message}`);
            }
            await sleep(LOGIN_RETRY_DELAY_MS);
        }
    }
    throw lastErr;
}

/**
 * After login, iterate through all account numbers for this login
 * and scrape each bill.
 */
async function scrapeAllAccounts(page, account, acctNums) {
    // account.acct_nums contains the account numbers that need scraping for this login
    const accountNumbers = account.acct_nums || [];
    debug(`[${loginDetails.online_access_username}]: found ${accountNumbers.length} accounts to scrape`);

    for (let i = 0; i < accountNumbers.length; i++) {
        const acctNum = accountNumbers[i];
        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accountNumbers.length} | ${acctNum}`);
        try {
            await scrapeAccount(page, acctNum);
        } catch (err) {
            debug(`[${loginDetails.online_access_username}][${acctNum}]: Error scraping account`, err);
        }
        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accountNumbers.length} | ${acctNum}`);
        await randomSleepDuration(debug, 3, 7);
    }
}

/**
 * Scrape a single account:
 * 1. Navigate to Accounts page
 * 2. Search for the account number (without dashes/spaces)
 * 3. Expand the vendor if collapsed
 * 4. Find the account, click "View Bill"
 * 5. On bill detail page, capture as PDF
 */
async function scrapeAccount(page, acctNum) {
    // Strip dashes and spaces from account number for search
    const searchableAcctNum = acctNum.replace(/[-\s\.]/g, '');
    debug(`[${acctNum}]: searching for account with query: ${searchableAcctNum}`);

    // Step 1: Navigate to accounts page
    await navigateToAccountsPage(page);
    await randomSleepDuration(debug, 2, 4);

    // Step 2: Search for account
    await searchForAccount(page, searchableAcctNum);
    await randomSleepDuration(debug, 2, 4);

    // Step 3: Expand vendor if needed
    await expandVendorIfNeeded(page);
    await randomSleepDuration(debug, 1, 3);

    // Step 4: Find the account in the list and get its View Bill link
    const billHref = await findAccountViewBillLink(page, searchableAcctNum);
    if (!billHref) {
        debug(`[${acctNum}]: Could not find View Bill link, skipping`);
        return;
    }
    debug(`[${acctNum}]: found View Bill link: ${billHref}`);

    // Step 5: Click View Bill to go to bill detail
    await page.evaluate((href) => {
        const links = document.querySelectorAll('a.expanded_ebill_link');
        for (const link of links) {
            if (link.getAttribute('href') === href) {
                link.click();
                return;
            }
        }
        // Fallback: click the account_number link
        const acctLinks = document.querySelectorAll('a.account_number');
        for (const link of acctLinks) {
            if (link.getAttribute('href') === href) {
                link.click();
                return;
            }
        }
    }, billHref);

    await page.waitForSelector(selectors.accountInfoHeader, {timeout: 30000});
    await randomSleepDuration(debug, 2, 4);

    // Step 6: Get bill details (billing period, due date) and download PDF
    await downloadBillPdf(page, acctNum);
}

/**
 * Navigate to the accounts/bills page
 */
async function navigateToAccountsPage(page) {
    // Click the Accounts link in the header
    await page.evaluate(() => {
        const accountsLink = document.querySelector('a[href="#/bills"]');
        if (accountsLink) accountsLink.click();
    });
    // Wait for the accounts table to load
    await page.waitForSelector(selectors.searchInput, {timeout: 30000});
    await sleep(1500);
}

/**
 * Enter the account number in the search bar.
 * Uses triple-click to select all existing text, then types the new value.
 * This ensures Angular's ng-model picks up the change via real keyboard events.
 */
async function searchForAccount(page, searchableAcctNum) {
    await page.waitForSelector(selectors.searchInput, {visible: true, timeout: 15000});

    // Triple-click to select any existing text, then overwrite
    const inputEl = await page.$(selectors.searchInput);
    await inputEl.click({clickCount: 3});
    await sleep(300);
    await page.keyboard.press('Backspace');
    await sleep(500);

    // Type the account number character by character so Angular picks it up
    await page.type(selectors.searchInput, searchableAcctNum, {delay: 80});
    // Wait for the filter to apply (Angular digest cycle)
    await sleep(2500);
}

/**
 * Expand the vendor section if accounts are collapsed behind the caret.
 *
 * The toggle element is an <a ng-click="controller.toggleEntity(entity)">
 * containing text like "X Total Accounts" and a <span class="caret-lrg">.
 *
 * IMPORTANT: The caret CSS class ("up" vs not) can become stale when switching
 * between search queries, so we NEVER rely on it. Instead we:
 *   1. Check if .account_number elements are already visible (single-account
 *      vendors may auto-expand).
 *   2. If not, use Angular's scope.$apply() to call controller.toggleEntity()
 *      directly — this guarantees a proper digest cycle and DOM re-render.
 *      Plain DOM .click() on ng-click elements can toggle internal state
 *      without triggering Angular's re-render.
 */
async function expandVendorIfNeeded(page) {
    // Check if accounts are already visible (single-account vendors auto-expand)
    const alreadyExpanded = await page.evaluate(() => {
        return document.querySelectorAll('.account_number').length > 0;
    });
    if (alreadyExpanded) {
        debug('Accounts already visible, no expansion needed');
        return;
    }

    // Use Angular scope.$apply to toggle each collapsed entity
    debug('Expanding vendor via Angular scope toggle...');
    await page.evaluate(() => {
        const entityRows = document.querySelectorAll('.entity-container');
        for (const row of entityRows) {
            const scope = angular.element(row).scope();
            if (scope && scope.entity && !scope.entity.showing) {
                scope.$apply(() => {
                    scope.controller.toggleEntity(scope.entity);
                });
            }
        }
    });
    await sleep(2000);

    // Verify expansion worked
    const accountCount = await page.evaluate(() => {
        return document.querySelectorAll('.account_number').length;
    });
    if (accountCount === 0) {
        debug('WARNING: No accounts visible after Angular scope toggle — retrying with MouseEvent dispatch');
        // Fallback: dispatch a real MouseEvent on the toggle link
        await page.evaluate(() => {
            const links = document.querySelectorAll('a[ng-click*="toggleEntity"]');
            for (const link of links) {
                if (link.textContent.includes('Total Account')) {
                    const event = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
                    link.dispatchEvent(event);
                }
            }
        });
        await sleep(2500);
    }
}

/**
 * Find the View Bill link for a specific account number
 */
async function findAccountViewBillLink(page, searchableAcctNum) {
    return await page.evaluate((acctNum) => {
        const billRows = document.querySelectorAll('.bill-list-row');
        for (const row of billRows) {
            const acctEl = row.querySelector('.account_number');
            if (acctEl) {
                const displayedAcctNum = acctEl.textContent.replace('Account #:', '').trim();
                if (displayedAcctNum === acctNum) {
                    // Find the View Bill link - it's in the action-row sibling
                    const parent = row.parentElement; // .account-container
                    const viewBillLink = parent.querySelector('.expanded_ebill_link');
                    if (viewBillLink) {
                        return viewBillLink.getAttribute('href');
                    }
                    // Fallback: use the account number link which goes to the same place
                    return acctEl.getAttribute('href');
                }
            }
        }
        return null;
    }, searchableAcctNum);
}

/**
 * On the bill detail page, extract bill info and download as PDF.
 *
 * The site uses an AngularJS route `#/bills/{billId}/pdf` that renders
 * a printer-friendly view of the bill. We navigate the SAME page there
 * (via hash change) and use Puppeteer's page.pdf() to save it.
 * We must use the same tab because auth lives in sessionStorage (per-tab).
 */
async function downloadBillPdf(page, acctNum) {
    // Extract bill details from the Angular controller.
    // Walk up the scope chain from .pdf-download (or body) to find the
    // controller that holds the bill object and selectedStatement.
    const billInfo = await page.evaluate(() => {
        try {
            const startEl = document.querySelector('.pdf-download') || document.querySelector('.detail-box') || document.body;
            let scope = angular.element(startEl).scope();
            let ctrl = null;
            while (scope) {
                if (scope.controller && scope.controller.bill) { ctrl = scope.controller; break; }
                if (scope.$ctrl && scope.$ctrl.bill) { ctrl = scope.$ctrl; break; }
                scope = scope.$parent;
            }
            if (!ctrl) return {error: 'No controller with bill data found in scope chain'};

            const bill = ctrl.bill;
            const selectedStatement = ctrl.selectedStatement;

            // billingPeriodEnd is a Unix timestamp (seconds)
            let billingPeriodEnd = null;
            if (selectedStatement && selectedStatement.billingPeriodEnd) {
                const d = new Date(selectedStatement.billingPeriodEnd * 1000);
                const year = d.getFullYear();
                const month = String(d.getMonth() + 1).padStart(2, '0');
                const day = String(d.getDate()).padStart(2, '0');
                billingPeriodEnd = `${year}${month}${day}`;
            }

            // Fallback: parse due date from the DOM text
            let dueDate = null;
            const allEls = document.querySelectorAll('*');
            for (const el of allEls) {
                if (el.children.length === 0 && el.textContent.trim() === 'Due Date') {
                    const next = el.nextElementSibling;
                    if (next) {
                        const dateText = next.textContent.trim();
                        const m = dateText.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                        if (m) {
                            dueDate = `${m[3]}${m[1].padStart(2, '0')}${m[2].padStart(2, '0')}`;
                        }
                    }
                    break;
                }
            }

            return {
                billId: bill.id,
                accountNum: bill.account_num,
                billerName: bill.biller ? bill.biller.name : null,
                customPdfLink: bill.custom_pdf_link,
                billingPeriodEnd: billingPeriodEnd,
                dueDate: dueDate,
            };
        } catch (e) {
            return {error: e.message};
        }
    });

    if (billInfo.error) {
        debug(`[${acctNum}]: Error getting bill info: ${billInfo.error}`);
        return;
    }

    debug(`[${acctNum}]: Bill info: ${JSON.stringify(billInfo)}`);

    // Determine the date for the filename (prefer billingPeriodEnd, fallback to dueDate)
    const dateStr = billInfo.billingPeriodEnd || billInfo.dueDate || 'unknown';
    const billFileName = `${vendor}_${acctNum}_${dateStr}.pdf`;

    // Skip if already downloaded
    const filePath = path.join(browserHelper.__downloadPath, billFileName);
    const alreadyExists = await fs.access(filePath).then(() => true).catch(() => false);
    if (alreadyExists) {
        debug(`[${acctNum}]: Already downloaded: ${billFileName} — skipping`);
        return;
    }

    // Check if custom_pdf_link exists (some vendors provide a direct PDF URL)
    if (billInfo.customPdfLink && typeof billInfo.customPdfLink === 'string') {
        debug(`[${acctNum}]: Downloading PDF from custom link`);
        try {
            await downloadCustomPdf(page, billInfo.customPdfLink, billFileName);
            debug(`[${acctNum}]: Finished downloading ${billFileName}`);
            return;
        } catch (err) {
            debug(`[${acctNum}]: Error downloading custom PDF, falling back to page.pdf():`, err);
        }
    }

    // No custom PDF link — navigate to the /pdf route and capture with page.pdf().
    // The /pdf route automatically adds a "pdf" class to <body>, which triggers CSS
    // rules that hide the navigation, payment UI, and footer — producing a clean bill.
    //
    // IMPORTANT: We navigate the SAME page (not a new tab) because XpressBillPay
    // stores its auth token in sessionStorage, which is per-tab and not shared
    // with new tabs. Copying cookies alone is insufficient.
    //
    // FIX (2026-04-01): The site's /pdf route uses a wide flex layout (~3300px)
    // with the bill table on the left and Account Info / Total Charges on the right.
    // Puppeteer's page.pdf() renders at the paper width (~720px for Letter), which
    // truncates the table columns and completely hides the right-side panel.
    //
    // Solution: Set viewport to 1200px, inject CSS to force a single-column stacked
    // layout so the table, account info, and charges all flow vertically, then
    // capture in landscape mode (~960px usable width fits the 7-column table).
    debug(`[${acctNum}]: No custom PDF link, using page.pdf() on /pdf route`);

    // Save original viewport to restore later
    const originalViewport = page.viewport();

    try {
        // Set a narrower viewport so the Angular app and CSS render at a
        // width closer to what the PDF will use, preventing overflow/truncation.
        await page.setViewport({width: 1200, height: 900});

        // Navigate to the /pdf route via hash change (stays in same Angular app)
        await page.evaluate((billId) => {
            window.location.hash = '#/bills/' + billId + '/pdf';
        }, billInfo.billId);

        // Wait for Angular to render the bill detail view on the /pdf route
        await page.waitForSelector('.pdf-detail-header', {timeout: 30000});
        await sleep(2000); // Extra time for images/styles to settle

        // Inject CSS to force a single-column, print-friendly layout.
        // The site's default layout uses display:flex on .content with the bill
        // detail (.primary-content, float:left) and Account Info (.secondary-content)
        // side-by-side. At the landscape Letter render width (~960px) this causes
        // the right panel to overflow. We stack everything vertically and ensure
        // the table and charges fit within the page width.
        await page.evaluate(() => {
            const style = document.createElement('style');
            style.id = 'ep-pdf-layout-fix';
            style.textContent = `
                /* Force single-column stacked layout */
                .content {
                    display: block !important;
                    width: 100% !important;
                    max-width: 100% !important;
                    overflow: visible !important;
                }
                /* The bill content area floats left by default — clear it
                   so the Account Info panel stacks below instead of beside */
                .primary-content {
                    float: none !important;
                    width: 100% !important;
                    max-width: 100% !important;
                    overflow: visible !important;
                }
                /* The visible .secondary-content (inside the flex .content)
                   holds Account Info + Total Charges. Force it to stack below
                   the bill content instead of sitting to the right. */
                .secondary-content {
                    float: none !important;
                    width: 100% !important;
                    max-width: 100% !important;
                    margin-top: 15px !important;
                }
                /* Keep the payment-info secondary-content hidden (site's .pdf
                   class hides it, but reinforce to avoid accidental reveal) */
                .secondary-content > .payment-info {
                    display: none !important;
                }
                .detail-box {
                    width: 100% !important;
                    max-width: 100% !important;
                    box-sizing: border-box !important;
                    overflow: visible !important;
                }
                .pdf-detail-header {
                    width: 100% !important;
                    max-width: 100% !important;
                }
                /* Scale the meter readings table to fit within the page */
                table {
                    width: 100% !important;
                    table-layout: auto !important;
                    font-size: 11px !important;
                }
                table th, table td {
                    padding: 4px 6px !important;
                    word-break: break-word !important;
                    white-space: normal !important;
                }
                /* Ensure rows in Account Info and Total Charges don't overflow */
                .row {
                    width: 100% !important;
                    max-width: 100% !important;
                    margin-left: 0 !important;
                    margin-right: 0 !important;
                }
                body.pdf {
                    width: 100% !important;
                    overflow: visible !important;
                }
            `;
            document.head.appendChild(style);
        });
        await sleep(500); // Let styles apply and layout reflow

        await page.pdf({
            path: filePath,
            format: 'Letter',
            landscape: true,
            printBackground: true,
            margin: {top: '0.4in', right: '0.4in', bottom: '0.4in', left: '0.4in'}
        });

        // Clean up injected styles
        await page.evaluate(() => {
            const style = document.getElementById('ep-pdf-layout-fix');
            if (style) style.remove();
        });

        // Verify file was saved
        const stats = await fs.stat(filePath);
        if (stats.size < 1000) {
            debug(`[${acctNum}]: WARNING - PDF file seems too small (${stats.size} bytes)`);
        } else {
            debug(`[${acctNum}]: ✓ Saved: ${billFileName} (${stats.size} bytes)`);
        }
    } catch (err) {
        debug(`[${acctNum}]: Error generating PDF:`, err);
    } finally {
        // Restore original viewport for subsequent account scraping
        if (originalViewport) {
            await page.setViewport(originalViewport);
        }
    }
}

/**
 * Download a PDF from a custom link (when custom_pdf_link is a URL).
 * Fetches the PDF in the browser context (so session cookies are included)
 * and writes the buffer to disk.
 */
async function downloadCustomPdf(page, pdfUrl, billFileName) {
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
        throw new Error(`PDF buffer too small: ${buffer?.length} bytes`);
    }

    const filePath = path.join(browserHelper.__downloadPath, billFileName);
    await fs.writeFile(filePath, buffer);
    debug(`Downloaded custom PDF: ${billFileName} (${buffer.length} bytes)`);
}

main()
