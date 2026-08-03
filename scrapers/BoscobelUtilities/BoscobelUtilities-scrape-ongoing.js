require("dotenv").config();
const debug = require('debug')('ep-scraper:boscobelutilities');
const axios = require('axios');
const db = require("../../data/dw-config");
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const fs = require("fs").promises;
const path = require("path");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    waitForFileToStabilize,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);
const LOADING_TIMEOUT = 120 * 1000;
const RECAPTCHA_SITEKEY = '6LcbbJsUAAAAAHXQBPiWMaNvE9Tflw41mjYGJ3TV';

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    __requiresStealth: true,
    defaultNavigationTimeout: LOADING_TIMEOUT,
    defaultTimeout: 90 * 1000,
    scraperId: 0,
    headless: false,
};

let loginDetails = {
    loginUrl: "https://myaccount.boscobelutilities.com",
    usernameSelector: "#LoginEmail",
    passwordSelector: "#LoginPassword",
    loginButtonSelector: "button.loginBtn",
    loginSuccessSelector: 'a[href="/ManageAccounts"]',
    badCredentialsSelector: "#LoginErrorMessage",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// Override submitFormPromise to solve reCAPTCHA v2 invisible via 2captcha
browserHelper.submitFormPromise = async function overrideSubmitFormPromise(loginButtonSelector) {
    this.__debug('[captcha] Solving reCAPTCHA v2 invisible via 2captcha...');
    const pageUrl = this.page.url();
    const token = await solveRecaptchaV2(RECAPTCHA_SITEKEY, pageUrl, this.__debug);
    this.__debug(`[captcha] Token received (length: ${token.length})`);

    const navPromise = this.page.waitForNavigation({ waitUntil: 'networkidle0', timeout: LOADING_TIMEOUT });

    await this.page.evaluate((tok) => {
        // Inject token into reCAPTCHA response fields
        const textarea = document.querySelector('textarea[name="g-recaptcha-response"]');
        if (textarea) textarea.value = tok;
        const hiddenInput = document.querySelector('input[name="g-recaptcha-response"]');
        if (hiddenInput) hiddenInput.value = tok;

        // Call the site's onSubmit callback directly (AJAX login)
        if (typeof onSubmit === 'function') {
            onSubmit(tok);
        }
    }, token);

    await navPromise;
    this.__debug(`[captcha] Post-login navigation complete, URL: ${this.page.url()}`);

    // Handle intermediate loading/redirect pages
    if (this.page.url().includes('/Integration/LoginActions') || this.page.url().includes('Loading')) {
        this.__debug('[captcha] On loading page, waiting for redirect to Dashboard...');
        await this.page.waitForNavigation({ waitUntil: 'networkidle0', timeout: LOADING_TIMEOUT });
    }
};

/**
 * Solve reCAPTCHA v2 invisible using 2captcha API
 */
async function solveRecaptchaV2(sitekey, pageUrl, log) {
    const apiKey = process.env.TWO_CAPTCHA_API_KEY;
    if (!apiKey) throw new Error('TWO_CAPTCHA_API_KEY environment variable is not set');

    log('[2captcha] Submitting reCAPTCHA v2 invisible task...');

    const submitResp = await axios.get('https://2captcha.com/in.php', {
        params: {
            key: apiKey,
            method: 'userrecaptcha',
            googlekey: sitekey,
            pageurl: pageUrl,
            invisible: 1,
            json: 1,
        },
        timeout: 30000,
    });

    if (submitResp.data.status !== 1) {
        throw new Error(`2captcha submit error: ${submitResp.data.request}`);
    }

    const taskId = submitResp.data.request;
    log(`[2captcha] Task submitted, ID: ${taskId}. Polling for result...`);

    for (let attempt = 1; attempt <= 24; attempt++) {
        await sleep(5000);
        const pollResp = await axios.get('https://2captcha.com/res.php', {
            params: { key: apiKey, action: 'get', id: taskId, json: 1 },
            timeout: 15000,
        });
        if (pollResp.data.status === 1) {
            log(`[2captcha] Solved on attempt ${attempt}`);
            return pollResp.data.request;
        }
        if (pollResp.data.request !== 'CAPCHA_NOT_READY') {
            throw new Error(`2captcha poll error: ${pollResp.data.request}`);
        }
        log(`[2captcha] Attempt ${attempt}: not ready yet...`);
    }

    throw new Error('[2captcha] Timed out after 120s');
}

const MANAGE_ACCOUNTS_URL = 'https://myaccount.boscobelutilities.com/ManageAccounts';

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(1833, {});
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;
        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: loginDetails.online_access_username,
        };
        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1080,
                deviceScaleFactor: 2,
            });
            await browserHelper.logIn(loginDetails);

            // Handle intermediate loading/redirect page (e.g. /Integration/LoginActions)
            const postLoginUrl = browserHelper.page.url();
            if (postLoginUrl.includes('/Integration/LoginActions') || postLoginUrl.includes('/Home/Login')) {
                debug('On loading page, waiting for redirect to Dashboard...');
                await browserHelper.page.waitForNavigation({ waitUntil: 'networkidle0', timeout: LOADING_TIMEOUT }).catch(() => {});
            }
            await randomSleepDuration(debug, 2, 3);

            // Dismiss any post-login modal/overlay
            await dismissPostLoginModal(browserHelper.page);

            await scrapeAllAccounts(browserHelper, acctNums);
        } catch (err) {
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
            debug("Error scraping account:", loginDetails.online_access_username, err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

/**
 * Dismiss any modal/overlay that appears after login (common on MyMeter sites).
 */
async function dismissPostLoginModal(page) {
    const dismissed = await page.evaluate(() => {
        const closeBtn = document.querySelector('.modal .close, .modal-header button.close, button[data-dismiss="modal"]');
        if (closeBtn) { closeBtn.click(); return true; }
        const xBtn = document.querySelector('.modal button[aria-label="Close"], .overlay-close');
        if (xBtn) { xBtn.click(); return true; }
        return false;
    });
    if (dismissed) {
        debug('Dismissed post-login modal');
        await randomSleepDuration(debug, 1, 2);
    }
}

/**
 * Navigate to Manage Accounts, collect all bill forms, and download PDFs
 * for each target account. This is the MyMeter platform pattern:
 * - /ManageAccounts lists all accounts with "View Latest Bill" forms
 * - Each form has hidden fields (billIdentifier, tokens, dates, etc.)
 * - The billIdentifier starts with the account number (dashes stripped)
 * - Submitting the form via POST returns the PDF
 */
async function scrapeAllAccounts(browserHelper, acctNums) {
    const page = browserHelper.page;
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    debug(`Navigating to Manage Accounts: ${MANAGE_ACCOUNTS_URL}`);
    await page.goto(MANAGE_ACCOUNTS_URL, { waitUntil: 'networkidle0', timeout: LOADING_TIMEOUT });
    await randomSleepDuration(debug, 2, 3);

    // Wait for the bill forms/links to render
    await page.waitForSelector(
        'a.viewExternalBill, form[action*="ViewExternalBill"], form[action*="ViewBill"]',
        { timeout: 30000 }
    ).catch(() => {
        debug('Warning: No viewExternalBill links found with standard selector, will try broader search');
    });
    debug('Manage Accounts page loaded');

    // Collect all available bill forms on the page
    const billForms = await page.evaluate(() => {
        // Try the standard MyMeter form pattern first
        let forms = Array.from(document.querySelectorAll(
            'form[action*="ViewExternalBill"], form[action*="ViewBill"]'
        ));

        // If no forms found, also check for forms starting with SmallViewBill_
        if (forms.length === 0) {
            forms = Array.from(document.querySelectorAll('form')).filter(f =>
                f.name && f.name.startsWith('SmallViewBill_')
            );
        }

        return forms.map(f => {
            const token = (f.querySelector('input[name="__RequestVerificationToken"]') || {}).value || '';
            const billIdentifier = (f.querySelector('input[name="billIdentifier"]') || {}).value || '';
            const encBillId = (f.querySelector('input[name="encryptedbillIdentifier"]') || {}).value || '';
            const encAcctNum = (f.querySelector('input[name="encryptedAccountNumber"]') || {}).value || '';
            const billDate = (f.querySelector('input[name="billDate"]') || {}).value || '';
            const pin = (f.querySelector('input[name="pin"]') || {}).value || '';
            const encLedgerType = (f.querySelector('input[name="encryptedLedgerEntryType"]') || {}).value || '';
            const billDueDate = (f.querySelector('input[name="billDueDate"]') || {}).value || '';
            const zipCode = (f.querySelector('input[name="zipCode"]') || {}).value || '';

            return {
                formName: f.name || f.id || '',
                action: f.action || '',
                token,
                billIdentifier,
                encBillId,
                encAcctNum,
                billDate,
                pin,
                encLedgerType,
                billDueDate,
                zipCode,
            };
        });
    });

    debug(`Found ${billForms.length} bill form(s) on Manage Accounts page`);
    billForms.forEach(f => debug(`  Form: ${f.formName}, billIdentifier: ${f.billIdentifier}, billDate: ${f.billDate}`));

    for (const acctNum of acctNums) {
        debug(`\n[${acctNum}] Processing account...`);
        try {
            await downloadBillForAccount(browserHelper, String(acctNum), billForms);
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 1, 3);
    }
}

/**
 * Download the most recent bill PDF for a single account.
 * Matches account number (stripped of dashes) to a billIdentifier.
 */
async function downloadBillForAccount(browserHelper, acctNum, billForms) {
    const page = browserHelper.page;

    // Match: account "2181-10" → stripped "218110" → find billIdentifier starting with "218110"
    const strippedAcct = acctNum.replace(/-/g, '');
    const matchingForm = billForms.find(f => f.billIdentifier.startsWith(strippedAcct));

    if (!matchingForm) {
        debug(`[${acctNum}] No matching bill form found (stripped: ${strippedAcct}) — skipping`);
        debug(`[${acctNum}] Available billIdentifiers: ${billForms.map(f => f.billIdentifier).join(', ')}`);
        return;
    }

    debug(`[${acctNum}] Found bill form: ${matchingForm.formName}`);
    debug(`[${acctNum}] Bill identifier: ${matchingForm.billIdentifier}`);
    debug(`[${acctNum}] Bill date raw: ${matchingForm.billDate}`);

    // 1. Extract bill date for the filename
    const billDate = parseBillDate(matchingForm.billDate, matchingForm.billIdentifier);
    if (!billDate) {
        debug(`[${acctNum}] Could not parse bill date — skipping`);
        return;
    }
    debug(`[${acctNum}] Bill date: ${billDate}`);

    // 2. Download PDF via fetch POST (same pattern as SturgeonBay)
    const buffer = await fetchBillPdf(page, matchingForm, acctNum);
    if (!buffer || buffer.length < 1000) {
        debug(`[${acctNum}] PDF too small (${buffer?.length ?? 0} bytes) — skipping`);
        return;
    }

    // 3. Save file
    const fileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, buffer);
    debug(`[${acctNum}] Saved: ${fileName} (${buffer.length} bytes)`);
}

/**
 * Parse bill date from form data.
 * billDate field format: "M/D/YYYY H:MM:SS AM" (e.g., "4/7/2026 12:00:00 AM")
 * Fallback: extract last 8 chars from billIdentifier (YYYYMMDD)
 */
function parseBillDate(billDateStr, billIdentifier) {
    // Try parsing from billDate field first
    if (billDateStr) {
        const match = billDateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (match) {
            const [, month, day, year] = match;
            return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
        }
    }

    // Fallback: last 8 chars of billIdentifier may be YYYYMMDD
    if (billIdentifier && billIdentifier.length >= 8) {
        const datePart = billIdentifier.slice(-8);
        if (/^\d{8}$/.test(datePart)) {
            return datePart;
        }
    }

    return null;
}

/**
 * Fetch bill PDF via in-page fetch POST (carries session cookies).
 * Constructs the same POST the form would make and captures the PDF bytes.
 */
async function fetchBillPdf(page, formData, acctNum) {
    try {
        const base64 = await page.evaluate(async (fd) => {
            const params = new URLSearchParams();
            params.append('__RequestVerificationToken', fd.token);
            params.append('billIdentifier', fd.billIdentifier);
            params.append('encryptedbillIdentifier', fd.encBillId);
            params.append('encryptedAccountNumber', fd.encAcctNum);
            params.append('billDate', fd.billDate);
            params.append('pin', fd.pin);
            params.append('encryptedLedgerEntryType', fd.encLedgerType);
            params.append('billDueDate', fd.billDueDate);
            params.append('zipCode', fd.zipCode);

            const res = await fetch('/Bill/ViewExternalBill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                credentials: 'include',
                body: params.toString(),
            });

            if (!res.ok) {
                throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }

            // Check content type — should be PDF
            const contentType = res.headers.get('content-type') || '';
            if (!contentType.includes('pdf') && !contentType.includes('octet-stream')) {
                const text = await res.text();
                throw new Error(`Unexpected content type: ${contentType}. Body starts with: ${text.substring(0, 200)}`);
            }

            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, formData);

        return Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }
}

main();
