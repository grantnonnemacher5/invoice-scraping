require("dotenv").config();
const axios = require("axios");
const path = require("path");
const fsPromise = require("fs").promises;
const debug = require('debug')('ep-scraper:cityofames');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    sleep
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

// NOTE: City of Ames is a Click2GovCX portal (same family as CityOfStLouis).
// Two vendor-specific wrinkles:
//   (1) a primitive image-captcha on the login form (solved via 2captcha)
//   (2) an optional email-based 2FA interstitial (polled from the inbox
//       JSON produced by the external mail poller)
// -------------------------------------------------------------------------
// TODO: update `scraperId` once the utility_company_scraper id is known.
// -------------------------------------------------------------------------

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 0, // TODO: fill in
    headless: false
};

const CITY_OF_AMES_UTILITY_COMPANY_ID = 751;

let loginDetails = {
    // The user lands on index.html and clicks "Login" in the upper-right.
    initialUrl: 'https://ames-egov.aspgov.com/Click2GovCX/index.html',
    // Click2Gov renders the Login link one of two ways across municipalities.
    // Accept either so the scraper stays resilient to small template diffs.
    logInLinkSelector: 'a[href*="logonuser.html"], a[title="Login"], a#loginLink',
    usernameSelector: "input[name='email.emailId']",
    passwordSelector: "input[name='password']",
    loginButtonSelector: '#submitButton',
    // NOTE: we DO NOT use a logoff link as a success marker — the 2FA
    // interstitial also renders a logoff link, which would false-positive.
    // Real success is signalled by the Select Account link.
    invalidFormDataEntered: ".with-errors li",
    badCredentialsSelector: ".alert-danger p",

    // Image captcha. Selectors are intentionally broad; Click2Gov templates
    // vary. We pick the first match on the page at runtime.
    captchaImageSelector: 'img[src*="captcha" i], img[alt*="captcha" i], img[id*="captcha" i]',
    captchaInputSelector: 'input[name*="captcha" i], input[id*="captcha" i]',

    // Optional email-based 2FA (appears intermittently on some sessions).
    twoFactorMarkerSelector: 'input[name="email.validationKey"]',
    twoFactorCodeSelector: 'input[name="email.validationKey"]',
    twoFactorBypassSelector: '#bypassMultifactor',
    twoFactorSubmitSelector: '#submitButton',
    twoFactorErrorSelector: '.alert.alert-danger',
    // Inbox JSON produced by the external mail poller (see instruction.md).
    // Lives at the ScraperBuilder root (three levels up from this file).
    twoFactorInboxFile: path.resolve(__dirname, '..', '..', '..', 'inbox-utilities_energyprint_com.json'),
    twoFactorSenderFilter: '@cityofames.org',

    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$'
};

const dashboardSelectors = {
    selectAccountSelector: 'a[title="Select Account"], a[href*="accountlist.html"]',
    accountListItemSelector: 'tbody tr a[href*="accountinformation"], tbody tr a[href*="accountdetail"]',
    // Ames's inline "here" anchor carries title="latest bill" AND href
    // containing billingdetail.html, so the combined selector below
    // handles both Click2Gov variants (SiouxCity/StLouis).
    viewLatestBillLinkSelector: 'a[title="latest bill"], p a[href*="billingdetail.html"]',
    tableDataRowSelector: '#contentPanel > .labelrow, #contentPanel .labelRow, #contentPanel .dataRow',
    invoiceElementSelector: '#contentPanel'
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_USERNAMES = ['********'];

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(
        CITY_OF_AMES_UTILITY_COMPANY_ID,
        {EXCLUDED_USERNAMES, dateThreshold: 28}
    );

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\n===================== START: ${vendor} | ${loginDetails.online_access_username} =====================`);
        const baseError = {
            utility_company_scraper_id: customPuppeteerLaunchOptions.scraperId,
            online_access_username: loginDetails.online_access_username
        };

        try {
            await openLoginPage();
            await doLoginWithCaptcha();
            await scrapeGlobalAccount(account, account.acct_nums || []);
        } catch (err) {
            debug("Error scraping account:", loginDetails.online_access_username, err);
            await savePuppeteerError(
                {...baseError, screenshots: browserHelper.screenshotLog},
                err
            );
            if (browserHelper.page && await browserHelper.page.$('.cf-error-footer')) {
                debug(`[${loginDetails.online_access_username}]: blocked by Cloudflare :-(`);
            }
        }

        await browserHelper.closeCurrentContext();
        debug(`===================== END: ${vendor} | ${loginDetails.online_access_username} =====================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

/* -------------------------------------------------------------------------- */
/*  Login flow                                                                */
/* -------------------------------------------------------------------------- */

async function openLoginPage() {
    const page = await browserHelper.getPage();
    await page.goto(loginDetails.initialUrl, {waitUntil: 'networkidle0'});
    await page.waitForSelector(loginDetails.logInLinkSelector);
    await randomSleepDuration(debug);
    await browserHelper.elementClickUsingEvaluate(loginDetails.logInLinkSelector);
    await page.waitForSelector(loginDetails.usernameSelector, {visible: true});
    loginDetails.loginUrl = page.url();
}

async function doLoginWithCaptcha() {
    const page = browserHelper.page;

    // Wait for the login page + captcha image to be fully ready before we
    // touch any inputs. The captcha <input> has autofocus on Click2Gov
    // login, which is the source of the focus-stealing bug we hit when
    // using page.type() on the email field.
    await page.waitForFunction(() => document.readyState === 'complete', {timeout: 30000});
    await page.waitForFunction(
        (sel) => {
            const img = document.querySelector(sel);
            return !img || (img.complete && img.naturalWidth > 0);
        },
        {timeout: 15000},
        loginDetails.captchaImageSelector
    ).catch(() => debug("captcha image load wait timed out — continuing anyway"));

    // 1) Solve the captcha BEFORE filling any form field, so we can set
    //    all three inputs atomically in a single page.evaluate() using the
    //    native value setter. Bypasses focus-stealing completely.
    const captchaSolution = await getCaptchaSolution(page);

    await fillLoginFormNative(page, {
        user: loginDetails.online_access_username,
        pass: loginDetails.online_access_password,
        captcha: captchaSolution
    });

    await randomSleepDuration(debug, 1, 2);

    // 2) Submit login. 2FA may inject into the same URL without a
    //    navigation event, so don't fail if no navigation fires.
    await Promise.all([
        page.waitForNavigation({waitUntil: 'networkidle0', timeout: 60000}).catch(() => null),
        browserHelper.elementClickUsingEvaluate(loginDetails.loginButtonSelector)
    ]);
    await randomSleepDuration(debug, 2, 4);

    // 3) Fail fast on the common error surfaces.
    const bad = await page.$(loginDetails.badCredentialsSelector);
    if (bad) {
        const msg = await bad.evaluate(el => (el.textContent || '').trim());
        throw new Error(`Bad credentials or captcha rejected: ${msg}`);
    }

    // 4) Optional email-2FA.
    await handleTwoFactorIfPresent(page);

    // 5) Real success = Select Account link is present on the post-login
    //    landing page. We deliberately don't accept "logoff link present"
    //    because the 2FA interstitial also carries a Logoff link.
    await page.waitForSelector(dashboardSelectors.selectAccountSelector, {
        visible: true,
        timeout: 60000
    });
    debug(`[${loginDetails.online_access_username}]: Logged in successfully`);
}

/* -------------------------------------------------------------------------- */
/*  2captcha image-captcha helper                                             */
/* -------------------------------------------------------------------------- */

// Returns the captcha answer (string) or null if no captcha element is on
// the page. Does NOT touch the form fields.
async function getCaptchaSolution(page) {
    const captchaImg = await page.$(loginDetails.captchaImageSelector);
    const captchaInput = await page.$(loginDetails.captchaInputSelector);

    if (!captchaImg || !captchaInput) {
        debug("No captcha detected on login form; continuing without a solve.");
        return null;
    }

    const base64 = await captchaImg.screenshot({encoding: 'base64', type: 'png'});

    const apiKey = process.env.TWO_CAPTCHA_API_KEY;
    if (!apiKey) {
        debug("!!! TWO_CAPTCHA_API_KEY not set. Pausing for manual entry.");
        await manualCaptchaFallback();
        return null;
    }

    debug("Submitting captcha to 2captcha...");
    const inResp = await axios.post(
        'https://2captcha.com/in.php',
        new URLSearchParams({
            key: apiKey,
            method: 'base64',
            body: base64,
            json: '1'
        }).toString(),
        {headers: {'Content-Type': 'application/x-www-form-urlencoded'}}
    );

    if (inResp.data.status !== 1) {
        throw new Error(`2captcha in.php rejected our request: ${JSON.stringify(inResp.data)}`);
    }
    const captchaId = inResp.data.request;
    debug(`2captcha accepted job id=${captchaId}; polling for answer...`);

    let solution = null;
    const deadline = Date.now() + 90 * 1000;
    while (Date.now() < deadline) {
        await sleep(5000);
        const resResp = await axios.get('https://2captcha.com/res.php', {
            params: {key: apiKey, action: 'get', id: captchaId, json: 1}
        });
        if (resResp.data.status === 1) {
            solution = resResp.data.request;
            break;
        }
        if (resResp.data.request !== 'CAPCHA_NOT_READY') {
            throw new Error(`2captcha error: ${JSON.stringify(resResp.data)}`);
        }
    }
    if (!solution) {
        throw new Error("2captcha timed out waiting for a solution.");
    }

    debug(`2captcha solved captcha -> "${solution}"`);
    return solution;
}

// Fills every login field in a single page.evaluate() using the native
// HTMLInputElement.value setter. Avoids focus-stealing from autofocus.
async function fillLoginFormNative(page, {user, pass, captcha}) {
    await page.evaluate(
        ({userSel, passSel, captchaSel, user, pass, captcha}) => {
            function setNative(el, value) {
                if (!el) return;
                const proto = Object.getPrototypeOf(el);
                const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                if (desc && desc.set) desc.set.call(el, value);
                else el.value = value;
                el.dispatchEvent(new Event('input', {bubbles: true}));
                el.dispatchEvent(new Event('change', {bubbles: true}));
            }
            setNative(document.querySelector(userSel), user);
            setNative(document.querySelector(passSel), pass);
            if (captcha) {
                setNative(document.querySelector(captchaSel), captcha);
            }
            if (document.activeElement && document.activeElement.blur) {
                document.activeElement.blur();
            }
        },
        {
            userSel: loginDetails.usernameSelector,
            passSel: loginDetails.passwordSelector,
            captchaSel: loginDetails.captchaInputSelector,
            user, pass, captcha: captcha || ''
        }
    );
}

async function manualCaptchaFallback() {
    const readline = require('readline');
    const rl = readline.createInterface({input: process.stdin, output: process.stdout});
    await new Promise(resolve => rl.question(
        "Type the captcha in the browser, click login, then press Enter here... ",
        () => { rl.close(); resolve(); }
    ));
}

/* -------------------------------------------------------------------------- */
/*  Optional email-2FA handler                                                */
/* -------------------------------------------------------------------------- */

async function handleTwoFactorIfPresent(page) {
    const challenge = await page.$(loginDetails.twoFactorMarkerSelector);
    if (!challenge) {
        debug("No 2FA challenge detected.");
        return;
    }

    debug(`[${loginDetails.online_access_username}]: 2FA screen detected — polling inbox for code`);

    // Allow 30s negative grace for clock drift.
    const requestedAt = new Date(Date.now() - 30 * 1000);
    const code = await pollInboxForTwoFactorCode(
        loginDetails.twoFactorInboxFile,
        loginDetails.twoFactorSenderFilter,
        requestedAt,
        {deadlineMs: 120 * 1000, intervalMs: 6000}
    );
    if (!code) {
        throw new Error("2FA: timed out waiting for verification code email.");
    }
    debug(`[${loginDetails.online_access_username}]: 2FA code received: ${code}`);

    await page.evaluate(
        ({codeSel, bypassSel, code}) => {
            function setNative(el, value) {
                if (!el) return;
                const proto = Object.getPrototypeOf(el);
                const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                if (desc && desc.set) desc.set.call(el, value);
                else el.value = value;
                el.dispatchEvent(new Event('input', {bubbles: true}));
                el.dispatchEvent(new Event('change', {bubbles: true}));
            }
            setNative(document.querySelector(codeSel), code);
            const bypass = document.querySelector(bypassSel);
            if (bypass && !bypass.checked) bypass.click();
            if (document.activeElement && document.activeElement.blur) {
                document.activeElement.blur();
            }
        },
        {
            codeSel: loginDetails.twoFactorCodeSelector,
            bypassSel: loginDetails.twoFactorBypassSelector,
            code
        }
    );

    await randomSleepDuration(debug, 1, 2);
    await Promise.all([
        page.waitForNavigation({waitUntil: 'networkidle0', timeout: 60000}).catch(() => null),
        browserHelper.elementClickUsingEvaluate(loginDetails.twoFactorSubmitSelector)
    ]);
    await randomSleepDuration(debug, 2, 4);

    const stillOn2fa = await page.$(loginDetails.twoFactorMarkerSelector);
    if (stillOn2fa) {
        const err = await page.$(loginDetails.twoFactorErrorSelector);
        const msg = err ? await err.evaluate(el => (el.textContent || '').trim()) : 'unknown';
        throw new Error(`2FA rejected: ${msg}`);
    }
}

// Polls the inbox JSON for an email from `senderFilter` received on/after
// `requestedAt`, extracts the first 6-digit sequence, and returns it.
async function pollInboxForTwoFactorCode(inboxPath, senderFilter, requestedAt, {deadlineMs, intervalMs} = {}) {
    deadlineMs = deadlineMs || 120 * 1000;
    intervalMs = intervalMs || 6000;

    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
        try {
            const raw = await fsPromise.readFile(inboxPath, 'utf8');
            const emails = JSON.parse(raw);
            for (const e of emails) {
                const from = (e.from || '').toLowerCase();
                const received = e.receivedDateTime ? new Date(e.receivedDateTime) : null;
                if (!from.includes(senderFilter.toLowerCase())) continue;
                if (received && received < requestedAt) continue;
                const body = `${e.subject || ''}\n${e.bodyText || ''}`;
                const m = body.match(/\b(\d{6})\b/);
                if (m) return m[1];
            }
        } catch (err) {
            debug(`inbox poll read/parse issue (will retry): ${err.code || err.message}`);
        }
        await sleep(intervalMs);
    }
    return null;
}

/* -------------------------------------------------------------------------- */
/*  Account selection                                                         */
/* -------------------------------------------------------------------------- */

async function scrapeGlobalAccount(account, targetAcctNums = []) {
    const page = browserHelper.page;

    if (!(await openSelectAccountPage(page))) {
        debug(`[${account.online_access_username}]: could not find Select Account link.`);
        return;
    }

    const rowAccounts = await getAccountsLinksAndNamesFromTable(page);
    debug(`[${account.online_access_username}]: portal lists ${rowAccounts.length} accounts; target list has ${targetAcctNums.length}`);

    const normalizedTargets = targetAcctNums.map(normalizeAcctNum);
    // Retain the matched DB acct num on each row so downstream filename
    // construction can use the DB value verbatim (rather than whatever the
    // portal happens to display — which may be padded or unpadded).
    const matches = rowAccounts.reduce((acc, row) => {
        const norm = normalizeAcctNum(row.name);
        const idx = normalizedTargets.findIndex(t => t === norm || norm.endsWith(t) || t.endsWith(norm));
        if (idx !== -1) acc.push({...row, dbAcctNum: targetAcctNums[idx]});
        return acc;
    }, []);

    debug(`[${account.online_access_username}]: matched ${matches.length} of ${rowAccounts.length} rows.`, JSON.stringify(matches));

    for (let i = 0; i < matches.length; i++) {
        debug(`[${account.online_access_username}]: START [${matches[i].name}] (${i + 1}/${matches.length})`);
        await scrapeAccount(page, matches[i]);
        debug(`[${account.online_access_username}]: END   [${matches[i].name}] (${i + 1}/${matches.length})`);
    }
}

// Normalize by stripping leading zeros from EACH hyphen-separated segment.
//   "000000507-000000616" -> "507-616"
//   "507-616"             -> "507-616"
//   "0000"                -> "0"
function normalizeAcctNum(raw) {
    if (raw == null) return '';
    return String(raw).trim()
        .split('-')
        .map(seg => seg.replace(/^0+/, '') || '0')
        .join('-');
}

async function openSelectAccountPage(page) {
    await randomSleepDuration(debug);
    const selectAccountsLink = await page.$eval(
        dashboardSelectors.selectAccountSelector,
        anchor => anchor && anchor.href
    ).catch(() => null);
    if (!selectAccountsLink) return false;
    await page.goto(selectAccountsLink, {waitUntil: 'networkidle0'});
    await page.waitForSelector(dashboardSelectors.accountListItemSelector, {timeout: 30000}).catch(() => null);
    return true;
}

async function getAccountsLinksAndNamesFromTable(page) {
    return page.$$eval(dashboardSelectors.accountListItemSelector, anchors =>
        anchors.map(anchor => ({
            link: anchor.href,
            name: (anchor.innerText || anchor.textContent || '').trim()
        }))
    );
}

/* -------------------------------------------------------------------------- */
/*  Per-account: click latest bill + download single-page PDF                 */
/* -------------------------------------------------------------------------- */

async function clickOnLatestBillLinkIfItExists(page) {
    const viewBillLink = await page.$(dashboardSelectors.viewLatestBillLinkSelector);
    if (!viewBillLink) return false;

    await randomSleepDuration(debug);
    try {
        await Promise.all([
            browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewLatestBillLinkSelector),
            page.waitForNavigation({waitUntil: 'networkidle0', timeout: 60000}).catch(() => null)
        ]);
        return true;
    } catch (e) {
        debug("clickOnLatestBillLinkIfItExists error:", e);
        return false;
    }
}

async function getFormattedBillDateFromPage() {
    const dateMatch = await browserHelper.page.evaluate((rowSelector) => {
        const rows = document.querySelectorAll(rowSelector);
        for (const row of rows) {
            const text = (row.textContent || '').replace(/\s+/g, ' ').trim();
            const m = text.match(/Bill Date:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
            if (m) return `${m[3]}${m[1]}${m[2]}`;
        }
        const panel = document.querySelector('#contentPanel');
        if (panel) {
            const m = (panel.textContent || '').match(/Bill Date:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
            if (m) return `${m[3]}${m[1]}${m[2]}`;
        }
        return null;
    }, dashboardSelectors.tableDataRowSelector);
    return dateMatch;
}

async function scrapeAccount(page, row) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    await randomSleepDuration(debug);

    debug(`Navigating to account link: ${row.link}`);
    try {
        await page.goto(row.link, {waitUntil: 'networkidle0'});
    } catch (e) {
        debug(`Failed to access account link: ${row.link}`);
        return;
    }

    if (!(await clickOnLatestBillLinkIfItExists(page))) {
        debug(`[${row.name}]: no "latest bill" link found on account page.`);
        return;
    }

    debug(`[${row.name}]: landed on Bill Info page`);

    const billDate = await getFormattedBillDateFromPage();
    if (!billDate) {
        debug(`[${row.name}]: could not find bill date; falling back to today's date.`);
    }
    const dateToken = billDate || new Date().toISOString().slice(0, 10).replace(/-/g, '');

    // Use the DB-stored acct number verbatim so the filename is source-of-truth.
    const acctForFilename = row.dbAcctNum || normalizeAcctNum(row.name);
    const invoiceFileName = `${vendor}_${acctForFilename}_${dateToken}.pdf`;
    debug(`[${row.name}]: final filename -> ${invoiceFileName}`);

    const invoiceElement = await page.$(dashboardSelectors.invoiceElementSelector);
    if (!invoiceElement) {
        debug(`[${row.name}]: no invoice element (${dashboardSelectors.invoiceElementSelector}) found.`);
        return;
    }

    try {
        debug(`[${row.name}]: downloading ${invoiceFileName} ...`);
        await browserHelper.downloadHtmlBillAsPdf(invoiceElement, invoiceFileName);
        debug(`[${row.name}]: downloaded ${invoiceFileName} successfully.`);
    } catch (e) {
        debug(`[${row.name}]: download failed for ${invoiceFileName}:`, e);
    }

    await randomSleepDuration(debug);
}

main();
