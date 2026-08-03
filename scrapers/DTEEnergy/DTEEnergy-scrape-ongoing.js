require("dotenv").config();
const debug = require('debug')('ep-scraper:dteenergy');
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
    waitForFileToStabilize,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 406 (from DTEEnergy_account_data.csv)
const UTILITY_COMPANY_ID = 406;
const SCRAPER_ID = 0; // not well-maintained per project conventions

// ─── DTE Energy portal — verified via Chrome 2026-04-13 ─────────────────────
//
// Login:  https://newlook.dteenergy.com/wps/wcm/connect/dte-web/login
//   #input-Email, #input-Password, #signinAndReloadUnified (type=button)
//   reCAPTCHA v2: #gRecaptcha  (solved via 2captcha / puppeteer-extra-plugin-recaptcha)
//
// Post-login: redirects to /commercial/bill/index.jsp  (business account)
//
// Business selector modal (#select-business-modal):
//   Appears immediately after login.  Contains clickable <span class="blue-label">
//   inside <div class="col-md-12 business-list">.  Each span.onclick navigates
//   to #view/{accountNumber} on the current-bill page.
//
//   Businesses for this login:
//     "HEF-P DEARBORN"       → account 920059404110  (CSV: "9200 594 0411 0")
//     "HEF-M NOVA ECHO 2 LLC" → account 920070698245
//
// Current Bill page (/commercial/bill/index.jsp#view/{acct}):
//   - "View Billing Statement" link: a[href*="/api/file/pdf/bill/"]
//     class "button secondary-bill width-100"  → direct PDF download
//   - "Switch Business Name" link: a.switch-bp-open  → re-opens the modal
//   - Billing period text: "March 06 - April 06, 2026" under "Summary of Charges"
//   - Account number displayed in a span near "Account Number" heading
//
// Billing history: /commercial/billing-payment-history/index.jsp

const LOGIN_URL = "https://newlook.dteenergy.com/wps/wcm/connect/dte-web/login";
const COMMERCIAL_BILL_URL = "https://newlook.dteenergy.com/commercial/bill/index.jsp";

const SELECTORS = {
    // Login
    emailInput:         '#input-Email',
    passwordInput:      '#input-Password',
    signInButton:       '#signinAndReloadUnified',

    // Post-login: business selector modal
    businessModal:      '#select-business-modal',
    businessLabels:     '#select-business-modal .business-list .blue-label',

    // Current bill page
    switchBusiness:     'a.switch-bp-open',
    viewBillLink:       'a[href*="/api/file/pdf/bill/"]',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresRecaptchaSolver: true,
    __requiresStealth: true,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, { dateThreshold: 28 });

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getNewPage();

            await page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: browserHelper.__downloadPath,
            });

            await loginWithRecaptcha(page, loginAccount.online_access_username, loginAccount.online_access_password);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeLogin(page, loginAccount);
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

// ─── Login with reCAPTCHA solve ─────────────────────────────────────────────
async function loginWithRecaptcha(page, username, password) {
    debug(`[${username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 3, 6);

    await page.waitForSelector(SELECTORS.emailInput, { visible: true, timeout: 30000 });

    // Clear and type email
    await page.evaluate((sel) => { document.querySelector(sel).value = ''; }, SELECTORS.emailInput);
    await page.type(SELECTORS.emailInput, username, { delay: 80 });
    await randomSleepDuration(debug, 1, 3);

    // Type password
    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 10000 });
    await page.type(SELECTORS.passwordInput, password, { delay: 100 });
    await randomSleepDuration(debug, 2, 4);

    // Solve reCAPTCHA v2 via 2captcha
    debug(`[${username}] Solving reCAPTCHA...`);
    try {
        const { solved, error } = await page.solveRecaptchas();
        if (error) debug(`[${username}] reCAPTCHA solve warning:`, error);
        debug(`[${username}] reCAPTCHA solved: ${solved ? solved.length : 0} solution(s)`);
    } catch (captchaErr) {
        debug(`[${username}] reCAPTCHA solve failed:`, captchaErr.message);
    }
    await randomSleepDuration(debug, 2, 4);

    // Click Sign In (#signinAndReloadUnified is type="button")
    debug(`[${username}] Clicking Sign In...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.signInButton),
    ]);

    await randomSleepDuration(debug, 5, 8);

    // After login, we land on /commercial/bill/index.jsp
    // Check for errors
    const currentUrl = page.url();
    if (currentUrl.includes('/login')) {
        const bodyText = await page.evaluate(() => document.body.innerText);
        if (bodyText.includes('email or password you entered is incorrect')) {
            throw new Error('Login failed: incorrect email or password');
        }
        throw new Error('Login failed: still on login page');
    }

    debug(`[${username}] Login confirmed — now at: ${currentUrl}`);
}

// ─── Dismiss any alert/info modals that aren't the business selector ────────
async function dismissNonBusinessModals(page) {
    // Some sessions show random alert/info modals. Close them.
    const dismissed = await page.evaluate(() => {
        const modals = document.querySelectorAll('.modal.in, .modal.show');
        let closed = 0;
        modals.forEach(m => {
            // Skip the business selector modal — we need that one
            if (m.id === 'select-business-modal') return;
            // Try to close via X button, OK button, or dismiss link
            const closeBtn = m.querySelector(
                '.close, button.close, [data-dismiss="modal"], .btn-primary, .btn-default, a[href="#"]'
            );
            if (closeBtn) {
                closeBtn.click();
                closed++;
            }
        });
        return closed;
    });
    if (dismissed > 0) {
        debug(`Dismissed ${dismissed} non-business modal(s)`);
        await randomSleepDuration(debug, 1, 2);
    }
}

// ─── Process all accounts for one login ─────────────────────────────────────
async function scrapeLogin(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Account numbers to process: ${JSON.stringify(acct_nums)}`);

    if (!acct_nums || !acct_nums.length) {
        debug(`[${online_access_username}] No account numbers to scrape`);
        return;
    }

    // Dismiss any stray modals that aren't the business selector
    await dismissNonBusinessModals(page);

    // Wait for the business selector modal to appear
    debug(`[${online_access_username}] Waiting for business selector modal...`);
    try {
        await page.waitForSelector(SELECTORS.businessLabels, { visible: true, timeout: 15000 });
    } catch (e) {
        debug(`[${online_access_username}] Business selector modal not found — may be single-business account`);
    }

    // Get the list of businesses from the modal
    const businesses = await page.evaluate((sel) => {
        const labels = Array.from(document.querySelectorAll(sel));
        return labels.map(label => label.textContent.trim());
    }, SELECTORS.businessLabels);

    debug(`[${online_access_username}] Businesses available: ${JSON.stringify(businesses)}`);

    if (businesses.length > 0) {
        // Multi-business login: iterate each business, check which account it maps to
        for (let i = 0; i < businesses.length; i++) {
            debug(`[${online_access_username}] Selecting business: "${businesses[i]}"...`);
            try {
                await selectBusiness(page, i);
                await randomSleepDuration(debug, 3, 5);

                // Dismiss any alert modals that pop up after selecting business
                await dismissNonBusinessModals(page);
                await sleep(2000);

                // Get the account number from the URL hash (#view/{acctNum})
                const pageAcctNum = await page.evaluate(() => {
                    const hash = window.location.hash; // e.g. #view/920059404110
                    const match = hash.match(/#view\/(\d+)/);
                    return match ? match[1] : null;
                });

                debug(`[${online_access_username}] Business "${businesses[i]}" → account ${pageAcctNum}`);

                if (!pageAcctNum) {
                    debug(`[${online_access_username}] Could not determine account number for "${businesses[i]}", skipping`);
                    continue;
                }

                // Check if this account is one we need to scrape
                const matchingAcctNum = acct_nums.find(num => {
                    const cleanNum = num.replace(/\s+/g, '');
                    return pageAcctNum.includes(cleanNum) || cleanNum.includes(pageAcctNum);
                });

                if (!matchingAcctNum) {
                    debug(`[${online_access_username}] Account ${pageAcctNum} not in target list, skipping`);
                    // Switch back for next iteration
                    continue;
                }

                await downloadCurrentBill(page, matchingAcctNum, pageAcctNum, online_access_username);

                // If there are more businesses to process, click "Switch Business Name"
                if (i < businesses.length - 1) {
                    debug(`[${online_access_username}] Switching to next business...`);
                    await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.switchBusiness);
                    await randomSleepDuration(debug, 2, 4);
                    // Dismiss any stray modals
                    await dismissNonBusinessModals(page);
                }
            } catch (err) {
                debug(`[${online_access_username}] Error with business "${businesses[i]}": ${err.message}`);
                await savePuppeteerError(
                    { utility_company_scraper_id: SCRAPER_ID, online_access_username },
                    err
                );
            }
        }
    } else {
        // Single-business or no modal — try downloading directly for each account
        for (const acctNum of acct_nums) {
            const cleanAcctNum = acctNum.replace(/\s+/g, '');
            debug(`[${online_access_username}][${acctNum}] Processing (no business selector)...`);
            try {
                await downloadCurrentBill(page, acctNum, cleanAcctNum, online_access_username);
            } catch (err) {
                debug(`[${online_access_username}][${acctNum}] Error: ${err.message}`);
                await savePuppeteerError(
                    { utility_company_scraper_id: SCRAPER_ID, online_access_username, acct_num: acctNum },
                    err
                );
            }
            await randomSleepDuration(debug, 3, 5);
        }
    }
}

// ─── Select a business from the modal by index ─────────────────────────────
async function selectBusiness(page, index) {
    // Ensure the business selector modal is open
    const modalVisible = await page.evaluate(() => {
        const modal = document.getElementById('select-business-modal');
        return modal && (modal.classList.contains('in') || modal.classList.contains('show') || getComputedStyle(modal).display !== 'none');
    });

    if (!modalVisible) {
        // Try to open it via "Switch Business Name" link
        debug('Business modal not visible, clicking Switch Business Name...');
        await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.switchBusiness);
        await randomSleepDuration(debug, 2, 3);
    }

    // Wait for labels to be visible
    await page.waitForSelector(SELECTORS.businessLabels, { visible: true, timeout: 10000 });

    // Click the business label at the given index
    await page.evaluate((sel, idx) => {
        const labels = Array.from(document.querySelectorAll(sel));
        if (labels[idx]) {
            labels[idx].click();
        }
    }, SELECTORS.businessLabels, index);

    // Wait for the page to update (URL hash changes to #view/{accountNumber})
    await sleep(3000);
}

// ─── Download the current bill PDF ──────────────────────────────────────────
async function downloadCurrentBill(page, acctNum, cleanAcctNum, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Extract the bill date from the "Summary of Charges" section
    const billDate = await extractBillDate(page);
    debug(`[${username}][${acctNum}] Bill date: ${billDate}`);

    // Find the "View Billing Statement" link
    const pdfHref = await page.evaluate((sel) => {
        const link = document.querySelector(sel);
        return link ? link.href : null;
    }, SELECTORS.viewBillLink);

    if (!pdfHref) {
        throw new Error(`"View Billing Statement" link not found for account ${acctNum}`);
    }

    debug(`[${username}][${acctNum}] PDF link: ${pdfHref}`);

    const targetFileName = `${vendor}_${cleanAcctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // Snapshot existing files so we can detect the NEW download
    const existingFiles = new Set(
        (await fs.readdir(browserHelper.__downloadPath)).filter(f => /\.pdf$/i.test(f))
    );

    // Trigger download
    await browserHelper.createAnchorAndTriggerAClick(pdfHref, targetFileName);
    await sleep(3000);

    try {
        // Wait for a NEW pdf file that wasn't in our snapshot
        const downloadedFile = await waitForNewPDF(
            browserHelper.__downloadPath,
            existingFiles,
            { timeoutMs: 60000 }
        );
        if (downloadedFile && downloadedFile !== targetFileName) {
            await fs.rename(
                path.join(browserHelper.__downloadPath, downloadedFile),
                targetFilePath
            );
        }
        debug(`[${username}][${acctNum}] Saved: ${targetFileName}`);
    } catch (e) {
        // Fallback: fetch PDF via in-browser XHR
        debug(`[${username}][${acctNum}] File download didn't stabilize, trying response interception...`);
        const pdfBuffer = await tryFetchPDFBuffer(page, pdfHref);
        if (pdfBuffer) {
            await fs.writeFile(targetFilePath, pdfBuffer);
            debug(`[${username}][${acctNum}] Saved (fetched): ${targetFileName} (${pdfBuffer.length} bytes)`);
        } else {
            throw new Error(`Failed to download PDF for account ${acctNum}: ${e.message}`);
        }
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

// ─── Wait for a NEW PDF file (ignoring pre-existing ones) ─────────────────
async function waitForNewPDF(downloadPath, existingFiles, options = {}) {
    const { timeoutMs = 60000, checkIntervalMs = 500, stabilityThresholdMs = 2000 } = options;
    const deadline = Date.now() + timeoutMs;
    let lastSize = null;
    let lastSizeTime = null;
    let candidate = null;

    while (Date.now() < deadline) {
        const files = (await fs.readdir(downloadPath)).filter(f => /\.pdf$/i.test(f));
        const newFile = files.find(f => !existingFiles.has(f));

        // Also check for .crdownload (Chrome temp) that isn't in our snapshot
        const crFiles = (await fs.readdir(downloadPath)).filter(f => f.endsWith('.crdownload'));
        const newCr = crFiles.find(f => !existingFiles.has(f));

        if (newFile) {
            const fullPath = path.join(downloadPath, newFile);
            const stats = await fs.stat(fullPath);
            if (stats.size === 0) {
                await new Promise(r => setTimeout(r, checkIntervalMs));
                continue;
            }
            if (candidate !== newFile) {
                candidate = newFile;
                lastSize = stats.size;
                lastSizeTime = Date.now();
            } else if (stats.size !== lastSize) {
                lastSize = stats.size;
                lastSizeTime = Date.now();
            } else if (Date.now() - lastSizeTime >= stabilityThresholdMs) {
                debug(`New file stabilized: ${newFile} (${stats.size} bytes)`);
                return newFile;
            }
        } else if (newCr) {
            // Download in progress but not yet renamed to .pdf
            lastSize = null;
            candidate = null;
        }

        await new Promise(r => setTimeout(r, checkIntervalMs));
    }

    throw new Error('Timed out waiting for new PDF download');
}

// ─── Fetch PDF via page.evaluate XHR (fallback) ────────────────────────────
async function tryFetchPDFBuffer(page, pdfUrl) {
    try {
        // Use the browser's fetch API to get the PDF as an ArrayBuffer
        const base64 = await page.evaluate(async (url) => {
            const response = await fetch(url, { credentials: 'include' });
            if (!response.ok) return null;
            const buffer = await response.arrayBuffer();
            // Convert to base64 so we can pass it back to Node
            const bytes = new Uint8Array(buffer);
            let binary = '';
            for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            return btoa(binary);
        }, pdfUrl);

        if (base64) {
            return Buffer.from(base64, 'base64');
        }
    } catch (e) {
        debug(`tryFetchPDFBuffer failed: ${e.message}`);
    }
    return null;
}

// Bill date extraction
// Looks for "March 06 - April 06, 2026" pattern and returns END date as YYYYMMDD.
async function extractBillDate(page) {
    const dateStr = await page.evaluate(() => {
        const bodyText = document.body.innerText || '';
        const periodMatch = bodyText.match(
            /(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\s*[-\u2013]\s*((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s*\d{4})/i
        );
        if (periodMatch) return periodMatch[1].trim();
        const datePatterns = [
            /(?:bill|statement|invoice)\s*date[:\s]*(\w+\s+\d{1,2},?\s*\d{4})/i,
            /(?:bill|statement|invoice)\s*date[:\s]*(\d{1,2}\/\d{1,2}\/\d{4})/i,
            /(?:due)\s*date[:\s]*(\w+\s+\d{1,2},?\s*\d{4})/i,
        ];
        for (const pattern of datePatterns) {
            const match = bodyText.match(pattern);
            if (match) return match[1].trim();
        }
        return null;
    });
    if (dateStr) {
        try {
            const d = new Date(dateStr);
            if (!isNaN(d.getTime())) {
                const yyyy = d.getFullYear();
                const mm = String(d.getMonth() + 1).padStart(2, '0');
                const dd = String(d.getDate()).padStart(2, '0');
                return yyyy + mm + dd;
            }
        } catch (e) { /* fall through */ }
        const slashMatch = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (slashMatch) {
            return slashMatch[3] + slashMatch[1].padStart(2, '0') + slashMatch[2].padStart(2, '0');
        }
    }
    const now = new Date();
    return now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
}

main();
