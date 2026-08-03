require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofbremerton');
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
    // Start at the City of Bremerton utility billing page and click through to
    // InvoiceCloud like a human, per the scraping guidelines.
    initialUrl: "https://www.bremertonwa.gov/524/Utility-Billing",
    // "Pay & View Your Bill" / "View or Pay Your Bill" on the city page.
    // Both render with an href to invoicecloud.com/bremertonwa — we pick the first match.
    payBillOnCitySiteSelector: 'a[href="https://www.invoicecloud.com/bremertonwa"]',
    // "Pay Now" button on the InvoiceCloud landing → Customer Locator
    payNowSelector: 'a[id$="lnkExpressPay"]',
    loginFormLocateYourAccountSelector: 'input[placeholder*="Account"]',
    usernameSelector: "input[placeholder*='Account']",
    // Bremerton asks for "Customer Name" (full customer/business name) as the second field.
    passwordSelector: "input[placeholder*='Customer Name']",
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
    // Bremerton table columns (1-indexed):
    //   1 (empty) | 2 Invoice | 3 Account Number | 4 Customer Name
    //   5 Due Date | 6 Bill Total | 7 Balance Due | 8 Actions
    dueDateHeaderSelector: '.ic-table thead th:nth-child(5)',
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

    const {uniqueAccounts} = await getAccounts(659, {EXCLUDED_USERNAMES});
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

    // Step 1: Go to the City of Bremerton Utility Billing page
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.payBillOnCitySiteSelector);
    await randomSleepDuration(debug);

    // Step 2: Click "Pay & View Your Bill" → InvoiceCloud portal landing (Pay or View Bills)
    await browserHelper.elementClickUsingEvaluate(loginDetails.payBillOnCitySiteSelector);
    await page.waitForSelector(loginDetails.payNowSelector);
    await randomSleepDuration(debug);

    // Step 3: Click "Pay Now" → Customer Locator form
    await browserHelper.elementClickUsingEvaluate(loginDetails.payNowSelector);
    await page.waitForSelector(loginDetails.loginFormLocateYourAccountSelector);
    loginDetails.loginUrl = page.url();
}

async function scrapeGlobalAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    await randomSleepDuration(debug);

    // Bremerton defaults to descending-by-Due-Date already, but force the sort
    // to be safe — clicking header cycles neutral → asc → desc.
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
        // Fallback: Bremerton col 3 is the Account Number, not invoice #, but it
        // at least guards against undefined so the flow continues.
        invoiceNumber = await mostRecentInvoiceRow.$eval('td:nth-child(3)', el => el?.textContent?.trim());
    }
    if (!invoiceNumber) {
        debug(`[${account.online_access_username}]: No invoice number found!`);
        return;
    }
    debug(`[${account.online_access_username}]: invoiceNumber: ${invoiceNumber}`);

    // Due Date at column 5 on Bremerton
    const dueDateText = await mostRecentInvoiceRow.$eval('td:nth-child(5)', el => el?.textContent?.trim());
    debug(`[${account.online_access_username}]: dueDate: ${dueDateText}`);

    // Format date: "4/23/2026" → "20260423"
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
        // Fetch PDF in page context so session cookies flow through.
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
    // Forward in-page console.log lines tagged "[captcha-page]" into our debug stream
    // so we can see what's happening on the page during the captcha flow.
    const consoleListener = (msg) => {
        const text = msg.text();
        if (text.startsWith('[captcha-page]')) log(text);
    };
    page.on('console', consoleListener);

    try {
        const capturedAction = await page.evaluate(() => {
            return new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('action capture timed out')), 8000);

                const origExecute = grecaptcha.enterprise.execute.bind(grecaptcha.enterprise);
                grecaptcha.enterprise.execute = function(sitekey, opts) {
                    clearTimeout(timeout);
                    grecaptcha.enterprise.execute = origExecute;
                    console.log('[captcha-page] execute() intercepted during capture, action=' + (opts && opts.action));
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
        log(`[captcha] Enterprise action captured: "${capturedAction.action}" (sitekey ${capturedAction.sitekey})`);

        // Diagnostic: dump cbxRECAPTCHASuccess source so we can see what it does
        // with its argument. The previous run proved cbxRECAPTCHASuccess('')
        // returns synchronously and the form gets submitted, but the server still
        // rejects with "Please complete the checkbox challenge below" — strongly
        // suggesting the v2 token argument matters after all.
        const cbxSrc = await page.evaluate(() => {
            try {
                return typeof cbxRECAPTCHASuccess === 'function'
                    ? cbxRECAPTCHASuccess.toString().slice(0, 600)
                    : '<not a function>';
            } catch (e) { return '<error: ' + e.message + '>'; }
        });
        log(`[captcha] cbxRECAPTCHASuccess source: ${cbxSrc}`);

        const v2Sitekey = await findV2Sitekey(page, capturedAction.sitekey, log);

        const pageUrl = page.url();

        // Solve v3 enterprise + v2 checkbox in parallel. Theory: IC validates the
        // v2 checkbox response (the argument cbxRECAPTCHASuccess gets) server-side
        // independently of hdnReCAPTCHAToken — the empty string we passed last
        // round is what triggered "Please complete the checkbox challenge below".
        const [v3Token, v2Token] = await Promise.all([
            requestEnterpriseTokenFrom2Captcha(capturedAction.sitekey, capturedAction.action, pageUrl, log),
            v2Sitekey
                ? requestV2TokenFrom2Captcha(v2Sitekey, pageUrl, log)
                : Promise.resolve(''),
        ]);
        log(`[captcha] tokens received: v3=${v3Token.length} chars, v2=${v2Token.length} chars (v2Sitekey=${v2Sitekey || 'NOT FOUND — falling back to empty string'})`);

        const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 120000 });

        await page.evaluate((v3, v2) => {
            const tokenInput = document.querySelector("input[id$='hdnReCAPTCHAToken']");
            tokenInput.value = v3;
            console.log('[captcha-page] hdnReCAPTCHAToken set, length=' + tokenInput.value.length);
            console.log('[captcha-page] calling cbxRECAPTCHASuccess(<v2Token len=' + (v2 || '').length + '>)');
            try {
                cbxRECAPTCHASuccess(v2);
                console.log('[captcha-page] cbxRECAPTCHASuccess returned (sync)');
            } catch (e) {
                console.log('[captcha-page] cbxRECAPTCHASuccess threw: ' + (e && e.message));
                throw e;
            }
        }, v3Token, v2Token);

        // Snapshot in a try — last run this never logged, almost certainly because
        // navigation tore down the execution context mid-evaluate.
        try {
            await sleep(250);
            const snapshot = await page.evaluate(() => {
                const tokenInput = document.querySelector("input[id$='hdnReCAPTCHAToken']");
                const errEl = document.querySelector('.alert-danger #ic-well-message, .alert-danger');
                const challengeDiv = document.querySelector('#cbxChallengeDiv');
                const challengeVisible = challengeDiv && window.getComputedStyle(challengeDiv).display !== 'none';
                return {
                    tokenLen: tokenInput && tokenInput.value && tokenInput.value.length,
                    errText: errEl && errEl.innerText && errEl.innerText.trim().slice(0, 200),
                    challengeStillVisible: !!challengeVisible,
                    url: location.href,
                };
            });
            log(`[captcha] post-success snapshot: ${JSON.stringify(snapshot)}`);
        } catch (e) {
            log(`[captcha] snapshot skipped (likely navigation in progress): ${e.message}`);
        }

        await navPromise;
        log('[captcha] Enterprise challenge resolved — navigation complete');
    } finally {
        page.off('console', consoleListener);
    }
}

async function findV2Sitekey(page, enterpriseSitekey, log) {
    const result = await page.evaluate(() => {
        const dataEls = Array.from(document.querySelectorAll('[data-sitekey]'))
            .map(el => ({
                sitekey: el.getAttribute('data-sitekey'),
                tag: el.tagName,
                id: el.id || null,
                className: typeof el.className === 'string' ? el.className : null,
            }))
            .filter(c => c.sitekey);
        const iframeKeys = Array.from(document.querySelectorAll('iframe[src*="recaptcha"]'))
            .map(f => {
                const m = f.src.match(/[?&]k=([^&]+)/);
                return m ? m[1] : null;
            })
            .filter(Boolean);
        return { dataEls, iframeKeys };
    });
    log(`[captcha] sitekey discovery: dataEls=${JSON.stringify(result.dataEls)} iframeKeys=${JSON.stringify(result.iframeKeys)}`);

    const fromData = result.dataEls.find(c => c.sitekey !== enterpriseSitekey);
    if (fromData) return fromData.sitekey;
    const fromIframe = result.iframeKeys.find(k => k !== enterpriseSitekey);
    if (fromIframe) return fromIframe;
    return null;
}

async function requestV2TokenFrom2Captcha(sitekey, pageUrl, log) {
    const apiKey = process.env.TWO_CAPTCHA_API_KEY;
    if (!apiKey) throw new Error('TWO_CAPTCHA_API_KEY environment variable is not set');

    log(`[2captcha] Submitting v2 checkbox task (sitekey=${sitekey})`);
    const submitResp = await axios.get('https://2captcha.com/in.php', {
        params: {
            key: apiKey,
            method: 'userrecaptcha',
            googlekey: sitekey,
            pageurl: pageUrl,
            json: 1,
        },
        timeout: 30000,
    });
    if (submitResp.data.status !== 1) {
        throw new Error(`2captcha v2 submit error: ${submitResp.data.request}`);
    }
    const taskId = submitResp.data.request;
    log(`[2captcha] v2 task submitted, ID: ${taskId}`);

    for (let attempt = 1; attempt <= 24; attempt++) {
        await sleep(5000);
        const pollResp = await axios.get('https://2captcha.com/res.php', {
            params: { key: apiKey, action: 'get', id: taskId, json: 1 },
            timeout: 15000,
        });
        if (pollResp.data.status === 1) {
            log(`[2captcha] v2 solved after ~${attempt * 5}s`);
            return pollResp.data.request;
        }
        if (pollResp.data.request !== 'CAPCHA_NOT_READY') {
            throw new Error(`2captcha v2 poll error: ${pollResp.data.request}`);
        }
    }
    throw new Error('[2captcha] v2 timed out after 120s');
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
