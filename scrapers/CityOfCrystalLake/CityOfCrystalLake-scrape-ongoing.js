require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofcrystallake');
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
    // Crystal Lake uses the older InvoiceCloud "Site.aspx" landing variant
    // (lowercase ?g= rather than ?G=) which does NOT have a "Pay Now" button.
    // Instead the landing page lists invoice categories — for utility bills
    // the relevant link is labelled "Utility" and goes directly to
    // customerlocator.aspx (skipping the Pay-or-View intermediate).
    initialUrl: "https://www.invoicecloud.com/portal/2/Site.aspx?g=4004fd78-f486-48bc-99f1-0e48bfb502d9",
    // "Utility" category link on the Site.aspx landing → customerlocator.aspx
    payNowSelector: 'a[href*="customerlocator.aspx"]',
    loginFormLocateYourAccountSelector: 'input[placeholder*="Account Number"]',
    usernameSelector: "input[placeholder*='Account Number']",
    // Crystal Lake has no second login field — we reuse the account-number selector
    // as the password selector so browserHelper.logIn takes its "2-field" path and
    // types an empty string into the Account Number input (no-op) rather than
    // its "2-step" path (which looks for a password field to appear and would
    // time out here since none exists). online_access_password is empty in CSV.
    passwordSelector: "input[placeholder*='Account Number']",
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
    // Crystal Lake table columns (1-indexed):
    //   1 (empty) | 2 Invoice | 3 Account Number | 4 Customer Name
    //   5 Address | 6 Due Date | 7 Bill Total | 8 Balance Due | 9 Actions
    dueDateHeaderSelector: '.ic-table thead th:nth-child(6)',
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

    const {uniqueAccounts} = await getAccounts(651, {EXCLUDED_USERNAMES});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password || '';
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

    // Step 1: Go to the Crystal Lake InvoiceCloud landing page (Site.aspx variant)
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.payNowSelector);
    await randomSleepDuration(debug);

    // Step 2: Click the "Utility" category link → Customer Locator (Account Search) form
    // (There may be multiple customerlocator.aspx links — Utility is the first/only one for billing)
    await browserHelper.elementClickUsingEvaluate(loginDetails.payNowSelector);
    await page.waitForSelector(loginDetails.loginFormLocateYourAccountSelector);
    loginDetails.loginUrl = page.url();
}

async function scrapeGlobalAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    await randomSleepDuration(debug);

    // Crystal Lake table loads ascending-by-Due-Date by default (oldest first).
    // We force descending so the most recent invoice is the first row.
    // Clicking header cycles neutral → asc → desc.
    const dueDateHeader = await page.$(dashboardSelectors.dueDateHeaderSelector);
    if (dueDateHeader) {
        await page.evaluate(el => el.click(), dueDateHeader);
        await sleep(1000);
        await page.evaluate(el => el.click(), dueDateHeader);
        await sleep(1500);

        for (let retry = 0; retry < 2; retry++) {
            const cls = await page.evaluate(el => el.className, dueDateHeader);
            if (cls.includes('sorting_desc')) break;
            debug(`[sort] Header class is "${cls}", clicking again...`);
            await page.evaluate(el => el.click(), dueDateHeader);
            await sleep(1000);
        }
    }
    await sleep(500);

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
        // Fallback: Crystal Lake col 3 is Account Number, not invoice #, but
        // returning *something* keeps the flow alive when the description regex misses.
        invoiceNumber = await mostRecentInvoiceRow.$eval('td:nth-child(3)', el => el?.textContent?.trim());
    }
    if (!invoiceNumber) {
        debug(`[${account.online_access_username}]: No invoice number found!`);
        return;
    }
    debug(`[${account.online_access_username}]: invoiceNumber: ${invoiceNumber}`);

    // Due Date at column 6 on Crystal Lake
    const dueDateText = await mostRecentInvoiceRow.$eval('td:nth-child(6)', el => el?.textContent?.trim());
    debug(`[${account.online_access_username}]: dueDate: ${dueDateText}`);

    // Format date: "11/21/2025" → "20251121"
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

    const acctNum = account.online_access_username;
    const billFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    debug(`[${account.online_access_username}]: billFileName: ${billFileName}`);

    try {
        // Crystal Lake "View" links are NOT direct PDFs from InvoiceCloud. They
        // hit /templates/BSA/PDFViewerHandler.ashx which 302-redirects to
        // bsaonline.com/DirectReport/<opaque-token>, which serves the actual PDF.
        // Because that's a cross-origin redirect, the in-page fetch() approach
        // used by other IC scrapers fails (CORS blocks reading the body).
        // Instead we read cookies from the puppeteer page and use Node-side axios
        // to follow the redirect chain — bsaonline doesn't require auth cookies
        // since the token is in the URL itself.
        const pdfUrl = await mostRecentInvoiceRow.$eval(dashboardSelectors.viewBillSelector, el => el.href);
        debug(`[${account.online_access_username}]: Fetching PDF from ${pdfUrl.split('?')[0]}`);

        const cookies = await page.cookies();
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        const resp = await axios.get(pdfUrl, {
            responseType: 'arraybuffer',
            maxRedirects: 5,
            timeout: 60000,
            headers: {
                Cookie: cookieHeader,
                Referer: page.url(),
                'User-Agent': await page.evaluate(() => navigator.userAgent),
                Accept: 'application/pdf,*/*',
            },
            // Treat any redirect-handled status as success; let axios follow.
            validateStatus: s => s >= 200 && s < 400,
        });

        const buffer = Buffer.from(resp.data);
        if (!buffer || buffer.length < 1000) {
            debug(`[${account.online_access_username}]: PDF buffer too small (${buffer?.length} bytes) — skipping`);
            return;
        }
        // Sanity-check the magic bytes to make sure we got a real PDF and not an HTML error page.
        const head = buffer.slice(0, 4).toString('utf8');
        if (head !== '%PDF') {
            debug(`[${account.online_access_username}]: Response is not a PDF (magic="${head}") — skipping`);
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

async function overrideSubmitFormPromise(loginButtonSelector) {
    const navPromise = this.page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 });
    await this.elementClickUsingEvaluate(loginButtonSelector);
    await navPromise;

    const challenged = await isCaptchaChallengeVisible(this.page);
    if (!challenged) {
        this.__debug('[captcha] No challenge — proceeding normally');
        return;
    }

    this.__debug('[captcha] Enterprise challenge detected — solving via 2captcha...');
    await solveEnterpriseChallenge(this.page, this.__debug);
}

async function isCaptchaChallengeVisible(page) {
    return page.evaluate(() => {
        const div = document.querySelector('#cbxChallengeDiv');
        if (!div) return false;
        const s = window.getComputedStyle(div);
        return s.display !== 'none' && s.visibility !== 'hidden';
    });
}

async function solveEnterpriseChallenge(page, log) {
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

    const pageUrl = page.url();
    const token = await requestEnterpriseTokenFrom2Captcha(
        capturedAction.sitekey,
        capturedAction.action,
        pageUrl,
        log
    );
    log(`[captcha] 2captcha token received (length: ${token.length})`);

    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 120000 });
    await page.evaluate((tok) => {
        document.querySelector("input[id$='hdnReCAPTCHAToken']").value = tok;
        cbxRECAPTCHASuccess('');
    }, token);
    await navPromise;

    log('[captcha] Enterprise challenge resolved — navigation complete');
}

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
