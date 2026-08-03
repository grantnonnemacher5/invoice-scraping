require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofbentonville');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const axios = require("axios");
const fs = require("fs").promises;
const path = require("path");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// InvoiceCloud uses reCAPTCHA Enterprise (NOT standard v3).
// There are two sitekeys:
//   v3 enterprise (invisible, score-based): used to generate the token that's actually sent
//   v2 checkbox (shown as challenge widget):  used only as a human gate — the token it returns is IGNORED by IC JS
// The IC JS reads hdnReCAPTCHAToken (the enterprise token) and submits that.
// So we solve Enterprise v3 via 2captcha and inject directly — no checkbox solving needed.
const IC_ENTERPRISE_SITEKEY = '6LfLYE8bAAAAAHVJgSssNUG1wmbGVGdzFk6iF-a1';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 10,
    headless: false
}

let loginDetails = {
    // Bentonville's InvoiceCloud landing page (Pay or View Bills).
    // The session token "(S(...))" segment in the URL we observed is short-lived;
    // omitting it makes IC mint a fresh one on first visit.
    initialUrl: "https://www.invoicecloud.com/portal/2/Site2.aspx?G=72e3e987-5948-4934-ad9f-a6c122ca9855",
    // "Pay Now" link on the landing page → goes to customerlocator.aspx (Account Search form).
    payNowSelector: 'a[id$="lnkExpressPay"]',
    loginFormLocateYourAccountSelector: 'input[placeholder*="Account"]',
    usernameSelector: "input[placeholder*='Account']",
    passwordSelector: "input[placeholder*='Last Name']",
    loginButtonSelector: 'a[id*="btnSearch"]',
    loginSuccessSelector: '.ic-table tbody tr',
    badCredentialsSelector: ".alert-danger #ic-well-message",
    invalidFormDataEntered: "p.ic-input-client-error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    loginUrl: '$$____________$$',
};

const dashboardSelectors = {
    showAllSelector: 'select[name*="DataTables"]',
    dueDateHeaderSelector: '.ic-table thead th:nth-child(5)',  // "Due Date" column header (Bentonville layout)
    invoiceRowSelector: '.ic-table tbody tr',
    firstInvoiceSelector: '.ic-table tbody tr:first-child',
    viewBillSelector: 'a.primary-action,a.item-first',
    invoiceInfoSpanSelector: '.description.atc_node'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_USERNAMES = ['********']

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts} = await getAccounts(554, {EXCLUDED_USERNAMES});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 10,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await goToLoadCustomerBillsPage();
            await randomSleepDuration(debug);
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            debug("Error scraping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function goToLoadCustomerBillsPage() {
    const page = await browserHelper.getPage();
    await page.setUserAgent(browserHelper.__customUserAgent || browserHelper.getUserAgentForUsername(loginDetails.online_access_username));

    // Step 1: Go to the City of Bentonville InvoiceCloud landing page (Pay or View Bills)
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.payNowSelector);
    await randomSleepDuration(debug);

    // Step 2: Click "Pay Now" → Customer Locator (Account Search) form
    await browserHelper.elementClickUsingEvaluate(loginDetails.payNowSelector);
    await page.waitForSelector(loginDetails.loginFormLocateYourAccountSelector);
    loginDetails.loginUrl = page.url();
}

async function scrapeGlobalAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    await randomSleepDuration(debug);

    // The results table defaults to ascending by Due Date (oldest first).
    // We need to sort descending so the most recent invoice is the first row.
    //
    // DataTables client-side sort: click the Due Date header.
    // Default state class is "sorting" (neutral-asc). First click → "sorting_asc",
    // second click → "sorting_desc".  We click until we see sorting_desc.
    const dueDateHeader = await page.$(dashboardSelectors.dueDateHeaderSelector);
    if (dueDateHeader) {
        // Click once — goes from "sorting" to "sorting_asc"
        await page.evaluate(el => el.click(), dueDateHeader);
        await sleep(1000);
        // Click again — goes from "sorting_asc" to "sorting_desc"
        await page.evaluate(el => el.click(), dueDateHeader);
        await sleep(1500);

        // Verify it actually sorted descending; if not, keep clicking (max 2 more)
        for (let retry = 0; retry < 2; retry++) {
            const cls = await page.evaluate(el => el.className, dueDateHeader);
            if (cls.includes('sorting_desc')) break;
            debug(`[sort] Header class is "${cls}", clicking again...`);
            await page.evaluate(el => el.click(), dueDateHeader);
            await sleep(1000);
        }
    }
    await sleep(500);

    // Now the first row is the most recent invoice
    const mostRecentInvoiceRow = await page.$(dashboardSelectors.firstInvoiceSelector);
    if (!mostRecentInvoiceRow) {
        debug("No invoices found for account: ", account.online_access_username);
        return;
    }

    const hiddenBillInfo = await mostRecentInvoiceRow.$eval(dashboardSelectors.invoiceInfoSpanSelector, el => el?.innerText);
    debug(`[${account.online_access_username}]: hiddenBillInfo: ${hiddenBillInfo}`);

    const invoiceRegex = /Invoice #:(.*?)(?=\\n)/;
    const invoiceMatch = hiddenBillInfo.match(invoiceRegex);
    let invoiceNumber = invoiceMatch ? invoiceMatch[1].trim() : null;
    if (!invoiceNumber) {
        debug(`[${account.online_access_username}]: No invoice number found in description, trying fallback...`);
        // Fallback: try to get invoice number from the Bill # cell (column index 2)
        invoiceNumber = await mostRecentInvoiceRow.$eval('td:nth-child(3)', el => el?.textContent?.trim());
    }
    if (!invoiceNumber) {
        debug(`[${account.online_access_username}]: No invoice number found!`);
        return;
    }
    debug(`[${account.online_access_username}]: invoiceNumber: ${invoiceNumber}`);

    // Get the due date from the row (Bentonville: column 5)
    const dueDateText = await mostRecentInvoiceRow.$eval('td:nth-child(5)', el => el?.textContent?.trim());
    debug(`[${account.online_access_username}]: dueDate: ${dueDateText}`);

    // Format date: "4/2/2026" → "20260402"
    let invoiceDate = '';
    if (dueDateText) {
        const parts = dueDateText.split('/');
        if (parts.length === 3) {
            const month = parts[0].padStart(2, '0');
            const day = parts[1].padStart(2, '0');
            const year = parts[2];
            invoiceDate = `${year}${month}${day}`;
        }
    }

    // Build filename: CityOfBentonville_<acctNum>_20260402.pdf
    const acctNum = account.online_access_username;
    const billFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    debug(`[${account.online_access_username}]: billFileName: ${billFileName}`);

    try {
        // The View link (a.primary-action,a.item-first) opens a modal with an embedded PDF preview —
        // it does NOT trigger a browser download. The link href contains the direct
        // pdfviewer URL which returns application/pdf content directly.
        // We fetch it inside the page context so the browser's session cookies are
        // included automatically, then write the buffer to disk.
        const pdfUrl = await mostRecentInvoiceRow.$eval(dashboardSelectors.viewBillSelector, el => el.href);
        debug(`[${account.online_access_username}]: Fetching PDF from ${pdfUrl.split('?')[0]}`);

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
            debug(`[${account.online_access_username}]: PDF buffer too small (${buffer?.length} bytes) — skipping`);
            return;
        }

        // InvoiceCloud serves an HTML page (login/error) when the bill is unavailable.
        // Real PDFs always start with "%PDF-"; skip anything that doesn't.
        if (buffer.slice(0, 5).toString('ascii') !== '%PDF-') {
            debug(`[${account.online_access_username}]: Response is not a PDF (likely HTML — bill unavailable) — skipping`);
            return;
        }

        const filePath = path.join(browserHelper.__downloadPath, billFileName);
        await fs.writeFile(filePath, buffer);
        debug(`[${account.online_access_username}]: Finished downloading bill: ${billFileName} (${buffer.length} bytes)`);
    } catch (err) {
        debug(`[${account.online_access_username}]: Error downloading bill:`, err);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// reCAPTCHA Enterprise challenge handler
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Overrides browserHelper.submitFormPromise.
 * Clicks the submit button, then checks if InvoiceCloud returned a captcha
 * challenge (#cbxChallengeDiv visible). If so, solves it with 2captcha
 * Enterprise before returning — so logIn()'s loginSuccessSelector wait finds
 * the results page rather than timing out.
 */
async function overrideSubmitFormPromise(loginButtonSelector) {
    // Register navigation wait BEFORE clicking (Puppeteer requirement)
    const navPromise = this.page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 });
    await this.elementClickUsingEvaluate(loginButtonSelector);
    await navPromise;

    // Check whether InvoiceCloud returned the Enterprise captcha challenge page
    const challenged = await isCaptchaChallengeVisible(this.page);
    if (!challenged) {
        this.__debug('[captcha] No challenge — proceeding normally');
        return;
    }

    this.__debug('[captcha] Enterprise challenge detected — solving via 2captcha...');
    await solveEnterpriseChallenge(this.page, this.__debug);
}

/**
 * Returns true if #cbxChallengeDiv is present and visible on the page.
 */
async function isCaptchaChallengeVisible(page) {
    return page.evaluate(() => {
        const div = document.querySelector('#cbxChallengeDiv');
        if (!div) return false;
        const s = window.getComputedStyle(div);
        return s.display !== 'none' && s.visibility !== 'hidden';
    });
}

/**
 * Solves the InvoiceCloud Enterprise captcha challenge:
 *  1. Extracts the dynamic action via onloadCallback interception
 *  2. Submits to 2captcha Enterprise API, polls for token
 *  3. Injects token into hdnReCAPTCHAToken
 *  4. Calls cbxRECAPTCHASuccess('') — IC JS reads hdnReCAPTCHAToken and does PostBack
 *  5. Waits for the results navigation
 *
 * Key insight from IC source (ic-client-recaptcha.js):
 *   cbxRECAPTCHASuccess(token) ignores the v2 checkbox token entirely.
 *   It reads hdnReCAPTCHAToken (the enterprise v3 token) and submits that.
 *   So we only need to solve Enterprise v3 — no checkbox solving required.
 */
async function solveEnterpriseChallenge(page, log) {
    // Step 1: intercept onloadCallback to extract the dynamic action
    const capturedAction = await page.evaluate(() => {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('action capture timed out')), 8000);

            const origExecute = grecaptcha.enterprise.execute.bind(grecaptcha.enterprise);
            grecaptcha.enterprise.execute = function(sitekey, opts) {
                clearTimeout(timeout);
                grecaptcha.enterprise.execute = origExecute;
                resolve({ sitekey, action: opts && opts.action });
                return Promise.resolve('__intercepted__');
            };

            const origRender = grecaptcha.enterprise.render;
            grecaptcha.enterprise.render = function() { return 0; };
            setTimeout(() => { grecaptcha.enterprise.render = origRender; }, 3000);

            if (typeof onloadCallback === 'function') {
                onloadCallback();
            } else {
                clearTimeout(timeout);
                reject(new Error('onloadCallback not defined on page'));
            }
        });
    });
    log(`[captcha] Enterprise action: ${capturedAction.action}`);

    // Step 2: get a high-quality token from 2captcha Enterprise
    const pageUrl = page.url();
    const token = await requestEnterpriseTokenFrom2Captcha(
        capturedAction.sitekey,
        capturedAction.action,
        pageUrl,
        log
    );
    log(`[captcha] 2captcha token received (length: ${token.length})`);

    // Step 3: inject real token into hdnReCAPTCHAToken and trigger PostBack
    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 120000 });
    await page.evaluate((tok) => {
        document.querySelector("input[id$='hdnReCAPTCHAToken']").value = tok;
        cbxRECAPTCHASuccess('');  // IC JS reads hdnReCAPTCHAToken, ignores this arg
    }, token);
    await navPromise;

    log('[captcha] Enterprise challenge resolved — navigation complete');
}

/**
 * Calls the 2captcha API to solve reCAPTCHA Enterprise (v3 invisible).
 * Polls every 5s for up to 2 minutes.
 */
async function requestEnterpriseTokenFrom2Captcha(sitekey, action, pageUrl, log) {
    const apiKey = process.env.TWO_CAPTCHA_API_KEY;
    if (!apiKey) throw new Error('TWO_CAPTCHA_API_KEY environment variable is not set');

    log(`[2captcha] Submitting Enterprise task: action="${action}"`);
    const submitResp = await axios.get('https://2captcha.com/in.php', {
        params: {
            key: apiKey,
            method: 'userrecaptcha',
            version: 'v3',
            enterprise: 1,
            googlekey: sitekey,
            pageurl: pageUrl,
            action: action,
            min_score: 0.7,
            json: 1,
        },
        timeout: 30000,
    });

    if (submitResp.data.status !== 1) {
        throw new Error(`2captcha submit error: ${submitResp.data.request}`);
    }
    const taskId = submitResp.data.request;
    log(`[2captcha] Task submitted, ID: ${taskId}`);

    // Poll
    for (let attempt = 1; attempt <= 24; attempt++) {
        await sleep(5000);
        const pollResp = await axios.get('https://2captcha.com/res.php', {
            params: { key: apiKey, action: 'get', id: taskId, json: 1 },
            timeout: 15000,
        });
        if (pollResp.data.status === 1) {
            log(`[2captcha] Solved after ~${attempt * 5}s`);
            return pollResp.data.request;
        }
        if (pollResp.data.request !== 'CAPCHA_NOT_READY') {
            throw new Error(`2captcha poll error: ${pollResp.data.request}`);
        }
        log(`[2captcha] Not ready yet (attempt ${attempt}/24)...`);
    }
    throw new Error('[2captcha] Timed out after 120s');
}

main()
