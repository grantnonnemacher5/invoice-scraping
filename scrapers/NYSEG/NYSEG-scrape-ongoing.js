require("dotenv").config();
const debug = require('debug')('ep-scraper:nyseg');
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
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 738
const UTILITY_COMPANY_ID = 738;

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: Avangrid portal (Angular SPA) at portal.nyseg.com
// SSO:  Liferay-based login at sso.nyseg.com (OAuth2 redirect)
// Auth: Bearer JWT stored in sessionStorage("access_token")
// API:  https://apim.avangrid.com/nyseg/v1/accounts/{acctNum}/bill/LATEST/pdf
//
// Login flow:
//   URL: https://portal.nyseg.com/login  →  redirects to sso.nyseg.com
//   1. Dismiss cookie banner if present (a.accept-cookies "Continue")
//   2. Fill #_com_liferay_login_web_portlet_LoginPortlet_login (UserID)
//   3. Fill #_com_liferay_login_web_portlet_LoginPortlet_password (Password)
//   4. Click button[type="submit"] ("Sign In")
//   5. Success: redirected to portal.nyseg.com/dashboard/account-list
//
// Post-login page: "Manage Accounts" (/dashboard/account-list)
//   - Title: "Select Other Customer(s) I'm Authorized For:"
//   - Customer names are <a class="account-number-cell" href="javascript:void(0)">
//   - Clicking a customer SPA-renders an accounts table (top of same page):
//     - "Account Lookup" search input: PrimeNG <input pinputtext class="p-inputtext">
//       inside parent <div class="search-input">. No id/name/placeholder/aria-label.
//     - Account number buttons: <button class="account-number-cell"> with the
//       account number AND optional location name (e.g. "10010582517 HOSPITAL").
//       Class includes "button-link agr-link".
//     - Table is PAGINATED (e.g. "1 - 5 of 15"). Search input filters all pages.
//
// Per-account flow:
//   1. Navigate to /dashboard/account-list
//   2. Click customer name <a class="account-number-cell"> matching locating_instructions
//   3. Wait for account table to render (button.account-number-cell)
//   4. Click the <button class="account-number-cell"> matching the account number
//   5. Wait for /dashboard to load (account dashboard)
//   6. Click <button> "View latest bill" (class agr-button-primary)
//      → triggers window.open("", "_blank") AND
//        GET https://apim.avangrid.com/nyseg/v1/accounts/{acctNum}/bill/LATEST/pdf
//   7. Intercept the PDF response, save to file
//   8. Click <button class="button-accounts"> "Switch Account" → back to /dashboard/account-list

const LOGIN_URL = "https://portal.nyseg.com/login";
const ACCOUNT_LIST_URL = "https://portal.nyseg.com/dashboard/account-list";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    // __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#_com_liferay_login_web_portlet_LoginPortlet_login',
    passwordSelector: '#_com_liferay_login_web_portlet_LoginPortlet_password',
    loginButtonSelector: 'button[type="submit"]',
    // After successful login, multi-account users land on /dashboard/account-list
    // (with a.account-number-cell links), single-account users land on /dashboard
    // (with .button-accounts "Switch Account" button). Match either page.
    loginSuccessSelector: 'a.account-number-cell, button.account-number-cell, [class*="manage-accounts"], .button-accounts',
    badCredentialsSelector: '.alert.alert-danger',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Helper: open a fresh incognito context, login, and return the page ──────
async function freshLoginPage(loginAccount) {
    await browserHelper.getPage();
    await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

    await dismissCookieBanner(browserHelper.page);

    loginDetails.online_access_username = loginAccount.online_access_username;
    loginDetails.online_access_password = loginAccount.online_access_password;
    await browserHelper.logIn(loginDetails);
    debug(`[${loginAccount.online_access_username}] Logged in successfully`);

    await browserHelper.page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await randomSleepDuration(debug, 2, 3);
    await dismissModal(browserHelper.page);

    return browserHelper.page;
}

// ─── Helper: tear down the current incognito context safely ─────────────────
async function cleanupContext(label) {
    try {
        if (browserHelper.page) {
            const ctx = browserHelper.page.browserContext();
            const ctxPages = await ctx.pages();
            for (const p of ctxPages) {
                if (p !== browserHelper.page) {
                    await p.close().catch(() => {});
                }
            }
        }
        await browserHelper.closeCurrentContext();
    } catch (ctxErr) {
        debug(`[${label}] Context cleanup error (non-fatal):`, ctxErr.message);
        browserHelper.page = null;
        try {
            if (browserHelper.browser && !browserHelper.browser.isConnected()) {
                debug(`[${label}] Browser disconnected — will relaunch`);
                browserHelper.browser = null;
            }
        } catch (_) {
            browserHelper.browser = null;
        }
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
// Fresh incognito context per account — guarantees zero JS state contamination
// between accounts (no stacked fetch/XHR overrides, no stale Angular state).
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        const username = loginAccount.online_access_username;

        // Query DB for accounts under this login
        const accounts = await db("utility_accounts")
            .where("utility_company_id", UTILITY_COMPANY_ID)
            .where("online_access_username", username)
            .where("status", "Active")
            .where("invoice_requires_manual_processing", "!=", true)
            .where("latest_invoice_date", "<", new Date(Date.now() - 86400000 * 28))
            .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${username} =====`);
        debug(`[${username}] ${accounts.length} accounts to process`);

        for (const acct of accounts) {
            const acctNum = String(acct.acct_num);
            debug(`[${username}] Processing account: ${acctNum} (fresh context)`);

            try {
                // Fresh login for every account — completely clean JS environment
                const page = await freshLoginPage(loginAccount);

                // After login, check where we landed:
                //   Multi-account → /dashboard/account-list  (need customer + account selection)
                //   Single-account → /dashboard              (already on account dashboard)
                const postLoginUrl = page.url();
                const isSingleAccount = postLoginUrl.includes('/dashboard') && !postLoginUrl.includes('/account-list');
                if (isSingleAccount) {
                    debug(`[${username}][${acctNum}] Single-account login — already on dashboard`);
                }

                const customerName = extractCustomerName(acct.locating_instructions);
                await downloadForAccount(page, acctNum, customerName, username, isSingleAccount);
            } catch (err) {
                debug(`[${username}][${acctNum}] Error:`, err.message);
                await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
            }

            // Close this account's context before opening the next one
            await cleanupContext(`${username}/${acctNum}`);
            await randomSleepDuration(debug, 2, 4);
        }

        debug(`END: ===== ${vendor} | ${username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Dismiss cookie consent banner ───────────────────────────────────────────
// The sso.nyseg.com login page shows a cookie banner at the bottom:
//   <div class="alert avg-cookies-banner ...">
//     <a class="accept-cookies">Continue</a>
//   </div>
async function dismissCookieBanner(page) {
    try {
        const dismissed = await page.evaluate(() => {
            const btn = document.querySelector('a.accept-cookies');
            if (btn) { btn.click(); return true; }
            return false;
        });
        if (dismissed) {
            debug('Cookie banner dismissed');
            await randomSleepDuration(debug, 0.5, 1);
        }
    } catch (_) {
        // Banner not present — no action needed
    }
}

// ─── Dismiss modal popups ────────────────────────────────────────────────────
async function dismissModal(page) {
    try {
        const dismissed = await page.evaluate(() => {
            const closeSelectors = [
                '.modal .close',
                '.modal button[aria-label="Close"]',
                '.modal [class*="close"]',
                '[class*="modal"] button[aria-label="Close"]',
                '[class*="modal"] .close',
                '[role="dialog"] button[aria-label="Close"]',
                '[role="dialog"] [class*="close"]',
                '.overlay .close',
                '.popup .close',
                'button.close-modal',
            ];

            for (const selector of closeSelectors) {
                const btn = document.querySelector(selector);
                if (btn && btn.offsetHeight > 0) {
                    btn.click();
                    return selector;
                }
            }
            return null;
        });

        if (dismissed) {
            debug(`Modal dismissed via: ${dismissed}`);
            await randomSleepDuration(debug, 0.5, 1);
        }
    } catch (_) {
        // No modal present
    }
}

// (scrapeLogin removed — fresh context per account logic is now in main())

// ─── Extract customer name from locating_instructions ───────────────────────
// Real DB example: "Select Customer: Delaware Valley Hospitl"
function extractCustomerName(locatingInstructions) {
    if (!locatingInstructions) return null;

    // "Select Customer: <name>"
    const selectCustMatch = locatingInstructions.match(/select\s+customer[:\s]+(.+)/i);
    if (selectCustMatch) return selectCustMatch[1].trim();

    // "Click (on) customer: <name>"
    const clickCustMatch = locatingInstructions.match(/click(?:\s+on)?\s+customer[:\s]+(.+)/i);
    if (clickCustMatch) return clickCustMatch[1].trim();

    // "Customer ID: <ID>"
    const custIdMatch = locatingInstructions.match(/customer\s+id[:\s]+(.+)/i);
    if (custIdMatch) return custIdMatch[1].trim();

    // "under customer <name>"
    const underMatch = locatingInstructions.match(/under\s+customer[:\s]+(.+)/i);
    if (underMatch) return underMatch[1].trim();

    // "Customer #<ID>"
    const hashMatch = locatingInstructions.match(/customer\s*#\s*(.+)/i);
    if (hashMatch) return hashMatch[1].trim();

    return null;
}

// ─── Select customer on the account-list page ───────────────────────────────
// The customer names are <a class="account-number-cell"> links in the lower
// table ("Select Other Customer(s) I'm Authorized For:").
// Clicking one SPA-renders the accounts table in the upper portion of the page.
async function selectCustomer(page, customerName, username) {
    if (!customerName) return;

    debug(`[${username}] Selecting customer: "${customerName}"`);

    // Wait for the customer links to render. These are Angular-rendered
    // <a class="account-number-cell"> elements in a PrimeNG datatable.
    await page.waitForSelector('a.account-number-cell', { visible: true, timeout: 25000 })
        .catch(() => debug(`[${username}] a.account-number-cell not visible after 25s`));

    await dismissModal(page);

    // Poll until the target customer link appears and click it.
    // waitForFunction retries automatically, handling Angular's render cycle.
    const clicked = await page.waitForFunction(
        (targetName) => {
            const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
            const target = norm(targetName);

            const links = document.querySelectorAll('a.account-number-cell');
            for (const link of links) {
                if (norm(link.textContent).includes(target) && link.offsetHeight > 0) {
                    link.click();
                    return link.textContent.trim();
                }
            }
            return false;
        },
        { timeout: 25000 },
        customerName
    ).then(handle => handle.jsonValue())
     .catch(() => null);

    if (!clicked) {
        debug(`[${username}] Customer "${customerName}" not found after 25s — proceeding anyway`);
        return;
    }

    debug(`[${username}] Clicked customer: "${clicked}"`);

    // After clicking the customer link, the Angular SPA re-renders the upper
    // portion of the page with the accounts table. Wait for the account number
    // buttons to appear — these are the concrete proof the table has rendered.
    await page.waitForSelector('button.account-number-cell', { visible: true, timeout: 20000 })
        .catch(() => debug(`[${username}] Account buttons did not appear after 20s`));

    await randomSleepDuration(debug, 2, 3);
    await dismissModal(page);
}

// ─── Click the account number button ────────────────────────────────────────
// After selecting a customer, the accounts table shows buttons like:
//   <button class="account-number-cell ...">
//     <span>10010582517</span>
//     <span>HOSPITAL</span>
//   </button>
// The button textContent may include a location name (e.g. "10010582517 HOSPITAL").
// The table is PAGINATED (e.g. "1 - 5 of 15"), so the account may not be on
// the first page. The PrimeNG search input filters across ALL pages.
//
// Strategy:
//   1. Quick-check the currently visible page using includes() match (5s)
//   2. If not found, use the search input to filter, then match with includes()
async function selectAccount(page, acctNum, username) {
    const cleanAcctNum = acctNum.replace(/[\s-]/g, '');

    debug(`[${username}][${acctNum}] Looking for account button: ${cleanAcctNum}`);

    // Quick check: see if the account is on the currently visible page.
    // Use includes() because button text may contain location name after the number.
    // Short timeout — if it's not on page 1, fall through to search quickly.
    const clicked = await page.waitForFunction(
        (targetAcct) => {
            const buttons = document.querySelectorAll('button.account-number-cell');
            for (const btn of buttons) {
                if (btn.textContent.includes(targetAcct) && btn.offsetHeight > 0) {
                    btn.click();
                    return true;
                }
            }
            return false;
        },
        { timeout: 5000 },
        cleanAcctNum
    ).then(() => true)
     .catch(() => false);

    if (!clicked) {
        // Account not on the visible page — use search input to filter across all pages.
        debug(`[${username}][${acctNum}] Not on visible page — using search input to filter`);

        const searchUsed = await page.evaluate((cleanNum) => {
            const input = document.querySelector('.search-input input.p-inputtext') ||
                          document.querySelector('input[pinputtext]') ||
                          document.querySelector('input.p-inputtext');
            if (!input || input.offsetHeight === 0) return false;

            input.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype, 'value'
            ).set;
            nativeSetter.call(input, cleanNum);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }, cleanAcctNum);

        if (searchUsed) {
            debug(`[${username}][${acctNum}] Typed "${cleanAcctNum}" into search input`);
            await randomSleepDuration(debug, 2, 3);

            // Click the matching button after filter — use includes() for location text
            const foundAfterSearch = await page.waitForFunction(
                (targetAcct) => {
                    const buttons = document.querySelectorAll('button.account-number-cell');
                    for (const btn of buttons) {
                        if (btn.textContent.includes(targetAcct) && btn.offsetHeight > 0) {
                            btn.click();
                            return true;
                        }
                    }
                    return false;
                },
                { timeout: 10000 },
                cleanAcctNum
            ).then(() => true)
             .catch(() => false);

            if (!foundAfterSearch) {
                throw new Error(`Account "${cleanAcctNum}" not found after search filter`);
            }
        } else {
            throw new Error(`Account "${cleanAcctNum}" not found — no button and no search input`);
        }
    }

    debug(`[${username}][${acctNum}] Clicked account button`);

    // Wait for the account dashboard (/dashboard) to load
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
    await randomSleepDuration(debug, 2, 3);
    await dismissModal(page);
}

// ─── Download the most recent bill for one account ──────────────────────────
async function downloadForAccount(page, acctNum, customerName, username, isSingleAccount = false) {
    const cleanAcctNum = acctNum.replace(/[\s-]/g, '');

    if (isSingleAccount) {
        // Single-account user — already on /dashboard after login, skip navigation
        debug(`[${username}][${acctNum}] Already on account dashboard — skipping account-list`);
        await dismissModal(page);
    } else {
        // ── 1. Navigate to the account list page ─────────────────────────────
        debug(`[${username}][${acctNum}] Navigating to account list...`);
        await page.goto(ACCOUNT_LIST_URL, { waitUntil: 'networkidle2', timeout: 60000 });
        await randomSleepDuration(debug, 2, 3);
        await dismissModal(page);

        // ── 2. Select customer name if present in locating_instructions ──────
        await selectCustomer(page, customerName, username);

        // ── 3. Click the account number button ──────────────────────────────
        await selectAccount(page, acctNum, username);
    }

    // ── 4. Click "View latest bill" and capture the PDF via CDP Fetch ────────
    debug(`[${username}][${acctNum}] Waiting for "View latest bill" button...`);

    // Wait for the account dashboard to fully render with the bill button.
    await page.waitForFunction(() => {
        const btns = document.querySelectorAll('button');
        return Array.from(btns).some(b =>
            b.textContent.trim().toLowerCase().includes('view latest bill') &&
            b.offsetHeight > 0
        );
    }, { timeout: 20000 }).catch(() => {
        debug(`[${username}][${acctNum}] "View latest bill" button not found within timeout`);
    });

    // Strategy: Monkey-patch window.fetch AND XMLHttpRequest inside the page
    // to clone/capture the PDF response body BEFORE Angular's code consumes it.
    //
    // Why CDP doesn't work here:
    //   - Fetch domain (Response stage): body is empty for streamed responses
    //   - Network domain: getResponseBody returns "no resource" because when JS
    //     consumes a response via fetch()/XHR, Chrome does NOT retain the body
    //     in the network stack's cache
    //
    // By overriding fetch() and XHR at the JS level, we intercept the response
    // at the same layer that Angular operates on. For fetch() we use
    // Response.clone() so both our capture and the SPA get a readable body.
    // For XHR we read the response in the 'load' handler (the response property
    // is reusable for XHR, unlike fetch).
    //
    // We also suppress window.open to prevent the new-tab blob viewer.

    // Inject the interceptors — save ALL originals on window so we can
    // fully restore them after capture. This is critical: the Angular SPA
    // does client-side routing on page.goto(), so JS state persists between
    // accounts. Without proper restore, stacked overrides corrupt Angular's
    // HTTP layer and break navigation.
    await page.evaluate(() => {
        window.__capturedPdfBase64 = null;
        window.__pdfCaptureError = null;
        window.__pdfCaptureMethod = null;

        const PDF_MARKER = '/bill/LATEST/pdf';

        // Helper: ArrayBuffer → base64 string
        function ab2base64(ab) {
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }

        // ── Save originals on window for later restore ──────────────────────
        if (!window.__originalFetch) window.__originalFetch = window.fetch;
        if (!window.__originalXHROpen) window.__originalXHROpen = XMLHttpRequest.prototype.open;
        if (!window.__originalXHRSend) window.__originalXHRSend = XMLHttpRequest.prototype.send;
        if (!window.__originalOpen) window.__originalOpen = window.open;

        // ── Override window.fetch ────────────────────────────────────────────
        window.fetch = async function(...args) {
            const url = (typeof args[0] === 'string') ? args[0]
                      : (args[0]?.url || '');

            const response = await window.__originalFetch.apply(this, args);

            if (url.includes(PDF_MARKER) && !window.__capturedPdfBase64) {
                try {
                    const cloned = response.clone();
                    const ab = await cloned.arrayBuffer();
                    window.__capturedPdfBase64 = ab2base64(ab);
                    window.__pdfCaptureMethod = 'fetch.clone';
                } catch (e) {
                    window.__pdfCaptureError = 'fetch: ' + e.message;
                }
            }
            return response;
        };

        // ── Override XMLHttpRequest ──────────────────────────────────────────
        XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this.__captureUrl = url;
            return window.__originalXHROpen.call(this, method, url, ...rest);
        };

        XMLHttpRequest.prototype.send = function(...args) {
            if (this.__captureUrl && this.__captureUrl.includes(PDF_MARKER)) {
                this.addEventListener('load', function() {
                    if (window.__capturedPdfBase64) return;
                    try {
                        if (this.responseType === 'arraybuffer') {
                            window.__capturedPdfBase64 = ab2base64(this.response);
                            window.__pdfCaptureMethod = 'xhr.arraybuffer';
                        } else if (this.responseType === 'blob') {
                            const reader = new FileReader();
                            reader.onload = () => {
                                const comma = reader.result.indexOf(',');
                                window.__capturedPdfBase64 = reader.result.slice(comma + 1);
                                window.__pdfCaptureMethod = 'xhr.blob';
                            };
                            reader.readAsDataURL(this.response);
                        } else {
                            window.__capturedPdfBase64 = btoa(this.responseText);
                            window.__pdfCaptureMethod = 'xhr.text';
                        }
                    } catch (e) {
                        window.__pdfCaptureError = 'xhr: ' + e.message;
                    }
                });
            }
            return window.__originalXHRSend.call(this, ...args);
        };

        // ── Suppress window.open ─────────────────────────────────────────────
        window.open = function() {
            return {
                document: { write: () => {}, close: () => {}, createElement: () => ({}) },
                close: () => {},
                focus: () => {},
                location: {},
            };
        };
    });

    debug(`[${username}][${acctNum}] Injected fetch/XHR/window.open interceptors`);

    // Click "View latest bill"
    const billClicked = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const match = btns.find(b =>
            b.textContent.trim().toLowerCase().includes('view latest bill') &&
            b.offsetHeight > 0
        );
        if (match) { match.click(); return match.textContent.trim(); }
        return null;
    });

    if (!billClicked) {
        await page.evaluate(() => {
            if (window.__originalFetch) { window.fetch = window.__originalFetch; delete window.__originalFetch; }
            if (window.__originalXHROpen) { XMLHttpRequest.prototype.open = window.__originalXHROpen; delete window.__originalXHROpen; }
            if (window.__originalXHRSend) { XMLHttpRequest.prototype.send = window.__originalXHRSend; delete window.__originalXHRSend; }
            if (window.__originalOpen) { window.open = window.__originalOpen; delete window.__originalOpen; }
        });
        debug(`[${username}][${acctNum}] "View latest bill" button not found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Clicked: "${billClicked}"`);

    // ── 5. Poll for the captured PDF base64 ──────────────────────────────────
    // The SPA makes the XHR/fetch, receives the response, creates a blob, and
    // tries to open it in a new tab. Our interceptor captures the base64 bytes
    // before that happens. Poll until __capturedPdfBase64 is set.
    const captureResult = await page.waitForFunction(() => {
        return window.__capturedPdfBase64 || window.__pdfCaptureError;
    }, { timeout: 30000 }).then(() => true).catch(() => false);

    const { base64, captureMethod, captureError } = await page.evaluate(() => ({
        base64: window.__capturedPdfBase64,
        captureMethod: window.__pdfCaptureMethod,
        captureError: window.__pdfCaptureError,
    }));

    // Clean up: restore ALL originals so Angular's HTTP layer isn't corrupted
    // for the next account. This is critical — without it, stacked overrides
    // break SPA navigation on subsequent accounts.
    await page.evaluate(() => {
        if (window.__originalFetch) { window.fetch = window.__originalFetch; delete window.__originalFetch; }
        if (window.__originalXHROpen) { XMLHttpRequest.prototype.open = window.__originalXHROpen; delete window.__originalXHROpen; }
        if (window.__originalXHRSend) { XMLHttpRequest.prototype.send = window.__originalXHRSend; delete window.__originalXHRSend; }
        if (window.__originalOpen) { window.open = window.__originalOpen; delete window.__originalOpen; }
        delete window.__capturedPdfBase64;
        delete window.__pdfCaptureError;
        delete window.__pdfCaptureMethod;
    });

    // Close any stray tabs (blob viewers, about:blank) in our incognito context.
    // IMPORTANT: browser.pages() returns DEFAULT context pages — use browserContext().pages().
    try {
        const ctx = page.browserContext();
        const ctxPages = await ctx.pages();
        for (const p of ctxPages) {
            if (p !== page && (p.url() === 'about:blank' || p.url().startsWith('blob:'))) {
                await p.close().catch(() => {});
            }
        }
    } catch (_) { /* context may already be closing */ }

    let buffer;
    if (base64 && base64.length > 0) {
        buffer = Buffer.from(base64, 'base64');
        debug(`[${username}][${acctNum}] PDF captured via ${captureMethod}: ${buffer.length} bytes`);
    } else {
        debug(`[${username}][${acctNum}] PDF capture failed: ${captureError || 'no data received within 30s'}`);
        return;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 6. Extract billing date from the dashboard page ──────────────────────
    const billingDate = await page.evaluate(() => {
        const body = document.body.innerText;
        // Try "Next billing date MM/DD/YYYY" or general MM/DD/YYYY pattern
        const patterns = [
            /(?:bill|billing|statement|issue)\s*date\s*(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/i,
            /(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/,
        ];
        for (const pattern of patterns) {
            const match = body.match(pattern);
            if (match) {
                const month = match[1].padStart(2, '0');
                const day = match[2].padStart(2, '0');
                return `${match[3]}${month}${day}`;
            }
        }
        return null;
    });

    const dateStr = billingDate || 'unknown';
    debug(`[${username}][${acctNum}] Billing date: ${dateStr}`);

    // ── 7. Save file ─────────────────────────────────────────────────────────
    const fileAcctNum = acctNum.replace(/[\s\-\/\\:]/g, '-');
    const targetFileName = `${vendor}_${fileAcctNum}_${dateStr}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}


main();