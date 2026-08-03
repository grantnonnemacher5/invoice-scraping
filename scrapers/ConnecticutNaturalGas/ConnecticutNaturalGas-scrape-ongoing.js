require("dotenv").config();
const debug = require('debug')('ep-scraper:cng');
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

// utility_company_id = 251
const UTILITY_COMPANY_ID = 251;

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: Avangrid portal (Angular SPA) at portal.cngcorp.com
// SSO:  Auth0-based login at sso.cngcorp.com (OAuth2 redirect)
// Auth: Bearer JWT stored in sessionStorage("access_token")
// API:  https://apim.avangrid.com/cng/v1/accounts/{acctNum}/bill/{date}/pdf
//       (uses specific date like 2026-03-24, NOT "LATEST" like NYSEG)
//
// Login flow:
//   URL: https://portal.cngcorp.com/login  →  redirects to sso.cngcorp.com/u/login
//   1. Fill #username (Username)
//   2. Fill #password (Password)
//   3. Click button[type="submit"][name="action"] ("Sign in")
//   4. Success: redirected to portal.cngcorp.com/dashboard/account-list
//   5. Bad credentials: Auth0 shows .ulp-error-info divs (become visible)
//
// Post-login page: "Manage Accounts" (/dashboard/account-list)
//   - Avangrid Angular SPA (same framework as NYSEG, simpler layout)
//   - NO customer selection step — all accounts listed directly in one table
//   - Account number buttons: <button class="account-number-cell"> containing
//     BOTH the account number AND customer name in inner <span> elements.
//     e.g. "04000112087909 Windsor Logistics Distribution Center"
//     Class includes "button-link agr-link".
//   - No search input visible for this account.
//
// Per-account flow:
//   1. Navigate to /dashboard/account-list
//   2. Click the <button class="account-number-cell"> whose text includes the account number
//   3. Wait for /dashboard to load (account dashboard)
//   4. Click <button> "View latest bill" (class agr-button-secondary)
//      → triggers window.open("", "_blank") AND
//        GET https://apim.avangrid.com/cng/v1/accounts/{acctNum}/bill/{date}/pdf
//   5. Intercept the PDF response via JS-level fetch/XHR override, save to file
//   6. Click <button class="button-accounts"> "Switch Account" → back to /dashboard/account-list

const LOGIN_URL = "https://portal.cngcorp.com/login";
const ACCOUNT_LIST_URL = "https://portal.cngcorp.com/dashboard/account-list";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    // Auth0 SSO at sso.cngcorp.com — simple #username / #password selectors
    usernameSelector: '#username',
    passwordSelector: '#password',
    // Auth0 puts a hidden submit button (.ulp-hidden-form-submit-button) BEFORE the
    // visible "Sign in" button — both match button[type="submit"][name="action"].
    // Use :not() to skip the hidden one so Puppeteer clicks the real button.
    loginButtonSelector: 'button[type="submit"][name="action"]:not(.ulp-hidden-form-submit-button)',
    // After successful login, multi-account users land on /dashboard/account-list
    // (with button.account-number-cell), single-account users land on /dashboard
    // (with .button-accounts "Switch Account" button). Match either page.
    loginSuccessSelector: 'button.account-number-cell, [class*="manage-accounts"], .button-accounts',
    // Auth0 shows validation errors in .ulp-error-info divs; also check for
    // the generic Auth0 error banner that appears on wrong credentials
    badCredentialsSelector: '#error-element-password:not([hidden]), .ulp-error-info[style*="display: block"], [class*="ulp-alert"], [id*="error"][class*="error"]:not([style*="display: none"])',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
// ─── Helper: open a fresh incognito context, login, and return the page ──────
async function freshLoginPage(loginAccount) {
    await browserHelper.getPage();
    await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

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
            .where("latest_invoice_date", "<", new Date(Date.now() - 86400000 * 24))
            .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${username} =====`);
        debug(`[${username}] ${accounts.length} accounts to process`);

        for (const acct of accounts) {
            const acctNum = String(acct.acct_num);
            debug(`[${username}] Processing account: ${acctNum} (fresh context)`);

            try {
                const page = await freshLoginPage(loginAccount);

                // After login, check where we landed:
                //   Multi-account → /dashboard/account-list  (need account selection)
                //   Single-account → /dashboard              (already on account dashboard)
                const postLoginUrl = page.url();
                const isSingleAccount = postLoginUrl.includes('/dashboard') && !postLoginUrl.includes('/account-list');
                if (isSingleAccount) {
                    debug(`[${username}][${acctNum}] Single-account login — already on dashboard`);
                }

                await downloadForAccount(page, acctNum, username, isSingleAccount);
            } catch (err) {
                debug(`[${username}][${acctNum}] Error:`, err.message);
                await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
            }

            await cleanupContext(`${username}/${acctNum}`);
            await randomSleepDuration(debug, 2, 4);
        }

        debug(`END: ===== ${vendor} | ${username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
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

// ─── Process all accounts for one login ──────────────────────────────────────
// (scrapeLogin removed — fresh context per account logic is now in main())

// ─── Click the account number button ────────────────────────────────────────
// The account-list page shows buttons like:
//   <button class="account-number-cell ...">
//     <span>04000112087909</span>
//     <span>Windsor Logistics Distribution Center</span>
//   </button>
// The button textContent includes both account number AND customer name,
// so we match using includes() rather than strict equality.
async function selectAccount(page, acctNum, username) {
    const cleanAcctNum = acctNum.replace(/[\s-]/g, '');

    debug(`[${username}][${acctNum}] Looking for account button: ${cleanAcctNum}`);

    // Wait for and click the matching button.account-number-cell.
    // Use waitForFunction to poll until it exists and is clickable.
    // Button text includes customer name (e.g. "04000112087909 Windsor Logistics...")
    // so we use includes() rather than strict equality.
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
        { timeout: 20000 },
        cleanAcctNum
    ).then(() => true)
     .catch(() => false);

    if (!clicked) {
        // Fallback: try the PrimeNG search input to filter, then click
        debug(`[${username}][${acctNum}] Button not found directly — trying search input`);

        const searchUsed = await page.evaluate((cleanNum) => {
            // The PrimeNG search input: <input pinputtext class="p-inputtext ...">
            // inside <div class="... search-input">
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

            // Poll for the matching button after filter — use waitForFunction
            // to handle Angular re-render delay after search input changes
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
async function downloadForAccount(page, acctNum, username, isSingleAccount = false) {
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

        // ── 2. Click the account number button ──────────────────────────────
        // (No customer selection step for CNG — all accounts listed directly)
        await selectAccount(page, acctNum, username);
    }

    // ── 3. Click "View latest bill" and capture the PDF ──────────────────────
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

        // CNG uses date-based URLs: /accounts/{acctNum}/bill/{date}/pdf
        const PDF_MARKER = '/pdf';
        const PDF_PATH_PREFIX = '/accounts/';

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

            if (url.includes(PDF_PATH_PREFIX) && url.endsWith(PDF_MARKER) && !window.__capturedPdfBase64) {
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
            if (this.__captureUrl && this.__captureUrl.includes(PDF_PATH_PREFIX) && this.__captureUrl.endsWith(PDF_MARKER)) {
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

    // ── 4. Poll for the captured PDF base64 ──────────────────────────────────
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

    // ── 5. Extract billing date from the dashboard page ──────────────────────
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

    // ── 6. Save file ─────────────────────────────────────────────────────────
    const fileAcctNum = acctNum.replace(/[\s\-\/\\:]/g, '-');
    const targetFileName = `${vendor}_${fileAcctNum}_${dateStr}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}


main();
