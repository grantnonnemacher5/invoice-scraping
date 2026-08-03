require("dotenv").config()
const debug = require('debug')('ep-scraper:fpl');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const path = require("path")
const fs = require("fs").promises
const zlib = require("zlib")

const company = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __requireStealth: true,
    args: ['--start-maximized'],
    __clickUsingEvaluate: true,
    defaultTimeout: 60 * 1000,
    defaultNavigationTimeout: 60 * 1000,
    headless: false
}

const EXCLUDED_USERNAMES = ["sallyh@marvin.com", "arlene.wilson@crowley.com"]

// ─── 2FA configuration ────────────────────────────────────────────────────────
// Mirrors the Ameren scraper pattern. The new (2026-05) FPL login can prompt
// for a 6-digit verification code emailed to the account-holder's address.
// We don't know in advance which accounts will be challenged — FPL's device-
// trust heuristics decide — so maybeHandleTwoFA() runs after every login and
// no-ops when the OTP page isn't present.
//
// Inbox JSON is shared across 2FA scrapers (Ameren, FPL, ...). FPL sends
// codes from FPL-Account-Management@e-mail.fpl.com to whatever address the
// account is registered under, forwarded into utilities@energyprint.com.
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');
const OTP_POLL_INTERVAL_MS = 10_000;       // 10 s between inbox checks
const OTP_MAX_WAIT_MS      = 240_000;      // 4 min total before giving up
// Max age of an FPL code we'll accept. FPL sometimes does NOT send a fresh
// email on a repeat login attempt; the previous code stays valid for a while
// and the site expects us to reuse it. Anything received within this window
// is fair game (with a preference for codes that weren't in the inbox at
// snapshot time — see waitForNewOtpCode).
const OTP_MAX_CODE_AGE_MS  = 10 * 60_000;  // 10 min
// OTP page selectors (Quasar/Vue, same redesign as the rest of login).
const OTP_INPUT_SELECTOR    = 'input[aria-label="Verification code"]';
const OTP_SUBMIT_SELECTOR   = 'button.fplnw-tracking-login-otp-page';

// 2026-05 login redesign: FPL split login into two stages on a Quasar/Vue page.
//   Stage 1: enter email/user id  -> click Continue (fplnw-tracking-login-page-step1a)
//   Stage 2: enter password       -> click Log In   (fplnw-tracking-login-page-step1b-login)
// Both stages share the same URL (/fpl-app/my-account/login). Input IDs are
// dynamic UUIDs (e.g. f_<uuid>), so we anchor on the stable aria-label values
// the framework emits from the field labels.
//
// browserHelper.logIn() already handles 2-stage flows: when the password field
// isn't visible on initial page load it submits the username form using
// loginButtonSelector[0], waits for the password selector to appear, then
// submits the final form via submitFormPromise (overridden below) using
// loginButtonSelector[1]. So this is a config change, not a flow change.
let loginDetails = {
    loginUrl: "https://www.fpl.com/my-account/login.html?redirectTo=/fpl-app/my-account/account-summary/summary?cid=aliaslogin",
    usernameSelector: 'input[aria-label="Email/User ID"]',
    passwordSelector: 'input[aria-label="Password"]',
    loginButtonSelector: [
        'button.fplnw-tracking-login-page-step1a',       // stage 1: Continue
        'button.fplnw-tracking-login-page-step1b-login', // stage 2: Log In (not the passkey variant)
    ],
    loginSuccessSelector: "body, #nav-bar-logout, div.accounts-info, .accounts-sort, div.accounts-header, .accounts-tools .views, [data-enable='nav-account-links-blocks']",
    // Old UI was Vuetify (.v-alert--outline.error--text); new UI is Quasar
    // (.q-field--error / [role="alert"]). Keep the old one in case any logins
    // still hit it; add Quasar variants. NOTE: exact Quasar error markup hasn't
    // been observed live yet — logLoginPageState() below dumps the page on any
    // login failure so we can refine these selectors after the first real run.
    badCredentialsSelector: '.v-alert--outline.error--text span, .q-field--error .q-field__messages, [role="alert"]',
    invalidFormDataEntered: '.label.error--text, .q-field--error .q-field__messages',
    utility_company_scraper_id: 10,
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    multiDashboardLink: "https://www.fpl.com/my-account/multi-dashboard.html",
    searchBoxSelector: "input[name='smartSearchField']",
    accountNumberLinkSelector: "a.account-number-link",
    accountsSelectionPagePartialLink: '/my-account/account-landing.html',
    billIsBeingDownloadedApiPath: 'documentretrieval/resources',
    downloadBillButtonSelector: '.downloadBill button, #core_view_form_Button_2',
}

// "FPL Northwest FL" (former Gulf Power) layout used by some logins.
// Lands on /fpl-app/my-account/account-lander/select-account instead of the
// multi-dashboard, and serves the bill PDF directly from a different host.
const altDashboardSelectors = {
    landerUrl: "https://www.fpl.com/fpl-app/my-account/account-lander/select-account",
    landerPathFragment: "/fpl-app/my-account/account-lander/",
    downloadBillButtonId: "nee_fpl_view_bill_download_btn",
    downloadPdfApiPath: "/accountservices/account/",
    downloadPdfApiSuffix: "/downloadPdf",
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(company);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts} = await getAccounts(64, {dateThreshold: 28, EXCLUDED_USERNAMES});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n START: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 10,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            debug(`[${loginDetails.online_access_username}]: login.start url=${loginDetails.loginUrl}`);
            await browserHelper.logIn(loginDetails);
            await maybeHandleTwoFA(browserHelper.page, loginDetails.online_access_username);
            await logLoginPageState(browserHelper.page, loginDetails.online_access_username, 'login.success');
            debug(`[${loginDetails.online_access_username}]: login.done`);
            await randomSleepDuration(debug, 3, 5)
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug(`[${loginDetails.online_access_username}]: login.error: ${err && err.message}`);
            // Capture the page state at the point of failure so we can diagnose
            // selector drift (especially Quasar error markup we haven't seen live yet).
            try { await logLoginPageState(browserHelper.page, loginDetails.online_access_username, 'login.failure'); }
            catch (e) { debug(`[${loginDetails.online_access_username}]: login.failure logging itself failed: ${e.message}`); }
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account) {
    debug(`[${loginDetails.online_access_username}]: Scrape global account`);

    // Detect alternate "FPL Northwest FL" layout from the post-login URL.
    const isAlternateLayout = page.url().includes(altDashboardSelectors.landerPathFragment);
    if (isAlternateLayout) {
        debug(`[${loginDetails.online_access_username}]: Detected alternate (FPL Northwest FL) layout`);
    }

    for (let acctNum of account.acct_nums) {
        try {
            debug(`[${loginDetails.online_access_username}]: Scraping ${acctNum}`)
            if (isAlternateLayout) {
                await downloadBillForAccountAlternate(page, acctNum)
            } else {
                await downloadBillForAccount(page, acctNum)
            }
        } catch(e) {
            console.log(`Error scraping ${acctNum}`, e)
            const baseError = {
                utility_company_scraper_id: 10,
                online_access_username: loginDetails.online_access_username,
            }
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, e)
        }
    }
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    const u = loginDetails.online_access_username;
    debug(`[${u}]: stage2.submit selector=${loginButtonSelector} preUrl=${this.page.url()}`);
    await this.page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});

    // The new Quasar login page is a SPA — a top-level navigation after the
    // password submit isn't guaranteed; the success route may be reached via
    // history.pushState. Race the navigation against a URL-change/success-
    // selector poll so we don't hang the full defaultNavigationTimeout when
    // navigation never fires.
    const preUrl = this.page.url();
    const clickPromise = this.page.click(loginButtonSelector);
    const navPromise = this.page.waitForNavigation({waitUntil: 'networkidle2'})
        .then(() => 'navigation')
        .catch(e => { debug(`[${u}]: stage2.waitForNavigation settled: ${e.message}`); return null; });
    const urlChangePromise = this.page.waitForFunction(
        (before) => location.href !== before,
        {timeout: 60000},
        preUrl,
    ).then(() => 'urlChange').catch(() => null);

    await clickPromise;
    const settled = await Promise.race([navPromise, urlChangePromise]);
    debug(`[${u}]: stage2.settled=${settled} postUrl=${this.page.url()}`);

    if (this.page.url().includes(dashboardSelectors.accountsSelectionPagePartialLink)) {
        debug(`[${u}]: stage2.landed on account selection page`);
    }
}

/**
 * Dump a structured snapshot of the current login page so we can diagnose
 * selector drift after the 2026-05 Quasar redesign. Safe to call mid-flow —
 * never throws (wraps in try/catch). Output goes through debug() so it's
 * visible whenever the ep-scraper:fpl namespace is enabled.
 */
async function logLoginPageState(page, username, label) {
    if (!page) {
        debug(`[${username}]: ${label}: (no page)`);
        return;
    }
    try {
        const snapshot = await page.evaluate(() => {
            const visible = (el) => !!el && el.offsetWidth > 0 && el.offsetHeight > 0;
            const inputs = Array.from(document.querySelectorAll('input'))
                .filter(visible)
                .map(i => ({
                    id: i.id || null,
                    name: i.name || null,
                    type: i.type,
                    aria: i.getAttribute('aria-label') || null,
                    placeholder: i.placeholder || null,
                }));
            const buttons = Array.from(document.querySelectorAll('button'))
                .filter(visible)
                .map(b => ({
                    text: (b.textContent || '').trim().slice(0, 40),
                    id: b.id || null,
                    type: b.type,
                    tracking: (b.className.match(/fplnw-tracking-[a-z0-9-]+/i) || [null])[0],
                }))
                .filter(b => b.text && !/^(FPL|Services|Explore|Support|Search|User|Log Out)$/i.test(b.text));
            const errors = Array.from(document.querySelectorAll(
                '.v-alert--outline.error--text, .q-field--error, [role="alert"], .error--text'
            ))
                .filter(visible)
                .map(e => ({
                    text: (e.textContent || '').trim().slice(0, 200),
                    classes: e.className,
                }));
            return {
                url: location.href,
                title: document.title,
                inputs,
                buttons,
                errors,
            };
        });
        debug(`[${username}]: ${label} url=${snapshot.url} title="${snapshot.title}"`);
        debug(`[${username}]: ${label} inputs=${JSON.stringify(snapshot.inputs)}`);
        debug(`[${username}]: ${label} buttons=${JSON.stringify(snapshot.buttons)}`);
        if (snapshot.errors.length) {
            debug(`[${username}]: ${label} errors=${JSON.stringify(snapshot.errors)}`);
        }
    } catch (e) {
        debug(`[${username}]: ${label}: snapshot failed: ${e.message}`);
    }
}

// ─── 2FA helpers ──────────────────────────────────────────────────────────────

/**
 * Detect the post-login email-OTP prompt and, if present, read the verification
 * code from the shared inbox JSON and submit it. No-op when no OTP page.
 * Modeled directly on Ameren's handleOtpFlow; FPL's OTP page is single-input
 * (not 6 separate boxes) and the email is sent automatically on login, so the
 * "Send Email" step Ameren has is unnecessary here.
 */
async function maybeHandleTwoFA(page, username) {
    const onOtpPage = await page.evaluate((sel) => {
        const i = document.querySelector(sel);
        return !!i && i.offsetWidth > 0 && i.offsetHeight > 0;
    }, OTP_INPUT_SELECTOR);
    if (!onOtpPage) {
        debug(`[${username}]: 2fa.skip — no verification-code input visible`);
        return;
    }
    debug(`[${username}]: 2fa.detected url=${page.url()}`);

    // Snapshot pre-existing codes so we only react to one that arrives now.
    const preExistingCodes = await snapshotInboxCodes();
    debug(`[${username}]: 2fa.preexisting_codes=${preExistingCodes.size}`);

    const code = await waitForNewOtpCode(username, preExistingCodes);
    if (!code) {
        throw new Error(`[${username}]: OTP code not received within ${OTP_MAX_WAIT_MS / 1000}s`);
    }
    debug(`[${username}]: 2fa.code_received=${code}`);

    // Enter the code via native setter so the Quasar input picks up the change.
    await page.waitForSelector(OTP_INPUT_SELECTOR, {visible: true, timeout: 30000});
    await page.evaluate((sel, otp) => {
        const input = document.querySelector(sel);
        if (!input) throw new Error('OTP input not found');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, otp);
        input.dispatchEvent(new Event('input', {bubbles: true}));
        input.dispatchEvent(new Event('change', {bubbles: true}));
    }, OTP_INPUT_SELECTOR, code);
    await new Promise(r => setTimeout(r, 1000)); // let Vue settle

    // Submit and wait for URL change away from the OTP page.
    const preUrl = page.url();
    await page.evaluate((sel) => {
        const btn = document.querySelector(sel);
        if (btn) btn.click();
    }, OTP_SUBMIT_SELECTOR);
    debug(`[${username}]: 2fa.submitted preUrl=${preUrl}`);

    try {
        await page.waitForFunction(
            (before) => location.href !== before,
            {timeout: 60000, polling: 500},
            preUrl,
        );
    } catch (e) {
        debug(`[${username}]: 2fa.no_url_change_after_submit: ${e.message}`);
    }
    debug(`[${username}]: 2fa.advanced url=${page.url()}`);

    // Post-OTP, FPL may interpose a "Create a Passkey" enrollment prompt
    // (Quasar page with heading "Create a Passkey"). Dismiss it with
    // SKIP FOR NOW, which lets us continue to the dashboard.
    await maybeSkipPasskeyPrompt(page, username);
}

async function maybeSkipPasskeyPrompt(page, username) {
    const SKIP_SELECTOR = 'button.fplnw-tracking-login-passkey-skip-now';
    // Give the post-OTP nav a moment to settle; the passkey page can lag a beat.
    try {
        await page.waitForSelector(SKIP_SELECTOR, {visible: true, timeout: 8000});
    } catch (_) {
        debug(`[${username}]: passkey.skip_not_present`);
        return;
    }
    debug(`[${username}]: passkey.prompt_detected — clicking SKIP FOR NOW`);
    const preUrl = page.url();
    await page.evaluate((sel) => {
        const btn = document.querySelector(sel);
        if (btn) btn.click();
    }, SKIP_SELECTOR);
    try {
        await page.waitForFunction(
            (before) => location.href !== before,
            {timeout: 30000, polling: 500},
            preUrl,
        );
    } catch (e) {
        debug(`[${username}]: passkey.no_url_change_after_skip: ${e.message}`);
    }
    debug(`[${username}]: passkey.skipped url=${page.url()}`);
}

// Return a Set of all FPL OTP codes currently in the inbox JSON.
async function snapshotInboxCodes() {
    const codes = new Set();
    try {
        const raw = await fs.readFile(INBOX_JSON_PATH, 'utf8');
        const emails = safeParseInboxJson(raw);
        for (const e of emails) {
            const c = extractFplOtpCode(e);
            if (c) codes.add(c);
        }
    } catch (e) {
        debug(`snapshotInboxCodes: ${e.message}`);
    }
    return codes;
}

// Poll the inbox JSON for an FPL OTP code.
//
// Selection rules (each poll, in order of preference):
//   1. Codes received within OTP_MAX_CODE_AGE_MS that are NOT in
//      preExistingCodes (i.e. arrived after we started waiting) — these are
//      the "fresh" codes we'd prefer.
//   2. Codes received within OTP_MAX_CODE_AGE_MS that ARE in
//      preExistingCodes (already in the inbox before we logged in) — used as
//      a fallback when FPL declines to send a new email because the prior
//      code is still valid. We accept the most recent one.
//
// If no candidate is found, we wait OTP_POLL_INTERVAL_MS and try again until
// OTP_MAX_WAIT_MS elapses.
async function waitForNewOtpCode(username, preExistingCodes) {
    const deadline = Date.now() + OTP_MAX_WAIT_MS;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, OTP_POLL_INTERVAL_MS));
        try {
            const raw = await fs.readFile(INBOX_JSON_PATH, 'utf8');
            const emails = safeParseInboxJson(raw);
            const now = Date.now();
            const candidates = [];
            for (const e of emails) {
                const c = extractFplOtpCode(e);
                if (!c) continue;
                const t = Date.parse(e.receivedDateTime || '');
                if (Number.isNaN(t)) continue;
                const age = now - t;
                if (age < 0 || age > OTP_MAX_CODE_AGE_MS) continue;
                candidates.push({code: c, age, fresh: !preExistingCodes.has(c)});
            }
            // Sort: fresh first, then youngest age.
            candidates.sort((a, b) => (Number(b.fresh) - Number(a.fresh)) || (a.age - b.age));
            if (candidates.length > 0) {
                const w = candidates[0];
                debug(`[${username}]: 2fa.code_found code=${w.code} age=${Math.round(w.age/1000)}s fresh=${w.fresh}`);
                return w.code;
            }
        } catch (e) {
            debug(`[${username}]: waitForNewOtpCode read error: ${e.message}`);
        }
        debug(`[${username}]: 2fa.no_code_yet retry_in_${OTP_POLL_INTERVAL_MS / 1000}s`);
    }
    return null;
}

// Parse inbox JSON tolerantly. Two failure modes observed live:
//  1. Mid-update: the poller is rewriting the file, last object truncated.
//  2. Smaller-than-before payload: the poller rewrites in place, so when the
//     new payload is shorter, the file's tail keeps the old bytes as NULs
//     (\x00). JSON.parse rejects NULs. Strip them first.
// Also handle single-object arrays in the fallback — those have NO `},`
// boundary (only one `}` before the closing `]`), so the lastIndexOf('},')
// fallback used to return -1 and yield an empty array.
function safeParseInboxJson(raw) {
    // Strip trailing NULs and whitespace. NULs use \x00 escape (not a raw
    // NUL byte in the source) so the file stays clean ASCII.
    raw = raw.replace(/\x00+$/, '').replace(/\s+$/, '');
    try {
        return JSON.parse(raw);
    } catch (_) {
        // Try truncating at the last inter-object boundary.
        const cut = raw.lastIndexOf('},');
        if (cut > 0) {
            try { return JSON.parse(raw.slice(0, cut + 1) + ']'); } catch (_) {}
        }
        // Single-object case: truncate at the last '}' and close the array.
        const lastBrace = raw.lastIndexOf('}');
        if (lastBrace > 0) {
            try { return JSON.parse(raw.slice(0, lastBrace + 1) + ']'); } catch (_) {}
        }
        return [];
    }
}

// Extract a 6-digit OTP code from an FPL verification email.
// Email shape observed 2026-05-28 (two slight variants across runs):
//   subject: "FPL: Complete your verification"
//   from:    "FPL Account Management <FPL-Account-Management@e-mail.fpl.com>"
//   bodyText variant A: "...Verification code\r\n\r\n\r\n452627\r\n..."
//   bodyText variant B: "...Verification Code\r\n425338\r\n..."         (capital C)
// Hence the /i flag. Always prefer bodyText over bodyPreview — bodyPreview
// truncates ~250 chars and can chop the 6-digit code into fewer digits.
function extractFplOtpCode(email) {
    const subject = email.subject || '';
    if (!/FPL.*verification/i.test(subject)) return null;
    const body = email.bodyText || email.bodyPreview || '';
    // "Verification code" label (any case) then any whitespace/newlines then 6 digits.
    const m = body.match(/Verification code\s+(\d{6})\b/i);
    return m ? m[1] : null;
}

/**
 * Navigate to the multi-dashboard page.
 * Waits for the search box to be available so we know the page has loaded.
 */
async function goToMultiDashboard(page) {
    debug(`[${loginDetails.online_access_username}]: goToMultiDashboard`);
    await page.goto(dashboardSelectors.multiDashboardLink, {waitUntil: 'networkidle2'});
    await page.waitForSelector(dashboardSelectors.searchBoxSelector, {visible: true, timeout: 60000});
    await randomSleepDuration(debug, 3, 5);
    debug(`[${loginDetails.online_access_username}]: goToMultiDashboard done`);
}

/**
 * Main per-account flow:
 *  1. Navigate to multi-dashboard
 *  2. Search for account number
 *  3. Click the account link -> navigates to account summary page
 *  4. Click VIEW BILL -> navigates to view-bill.html
 *  5. Click DOWNLOAD BILL -> triggers PDF download via documentretrieval API
 *  6. Extract billDate from the API URL
 *  7. Read PDF bytes from the captured response and write to disk
 */
async function downloadBillForAccount(page, accountNumber) {
    const FINAL_DOWNLOAD_DIR = browserHelper.__downloadPath;

    // Step 1: Navigate to multi-dashboard
    await goToMultiDashboard(page);

    // Step 2: Search for the account number
    const searchBox = await page.waitForSelector(dashboardSelectors.searchBoxSelector, {visible: true});
    // Clear any existing text first
    await page.evaluate(sel => {
        const el = document.querySelector(sel);
        if (el) { el.value = ''; el.dispatchEvent(new Event('input', {bubbles: true})); }
    }, dashboardSelectors.searchBoxSelector);
    await randomSleepDuration(debug, 1, 2);

    const cleanAccountNumber = accountNumber.replace(/-/g, "");
    await page.type(dashboardSelectors.searchBoxSelector, cleanAccountNumber, {delay: 80});
    debug(`[${loginDetails.online_access_username}]: Typed account number ${cleanAccountNumber}`);
    await randomSleepDuration(debug, 3, 5);

    // Step 3: Click the account number link
    // Wait for the filtered results to show the account link
    await page.waitForSelector(dashboardSelectors.accountNumberLinkSelector, {visible: true, timeout: 30000});
    debug(`[${loginDetails.online_access_username}]: Account link visible, clicking...`);

    await Promise.all([
        browserHelper.elementClickUsingEvaluate(dashboardSelectors.accountNumberLinkSelector),
        page.waitForNavigation({waitUntil: 'networkidle2', timeout: 60000}),
    ]);
    debug(`[${loginDetails.online_access_username}]: Navigated to account summary`);
    await randomSleepDuration(debug, 3, 5);

    // Step 4: Click VIEW BILL button
    // The button has class nee-fpl-btn-md (not -lg). Use a text-based approach for robustness.
    // IMPORTANT: Set up waitForNavigation BEFORE the click to avoid race condition.
    const navigationPromise = page.waitForNavigation({waitUntil: 'networkidle2', timeout: 60000});

    const viewBillClicked = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const viewBillBtn = buttons.find(b => b.textContent.trim().match(/view\s*bill/i));
        if (viewBillBtn) {
            viewBillBtn.click();
            return true;
        }
        return false;
    });

    if (!viewBillClicked) {
        throw new Error(`Account ${accountNumber}: VIEW BILL button not found on account summary page`);
    }

    debug(`[${loginDetails.online_access_username}]: Clicked VIEW BILL, waiting for view-bill page...`);
    await navigationPromise;
    await randomSleepDuration(debug, 3, 5);

    // Step 5: Click DOWNLOAD BILL and capture the bill via whichever channel
    // delivers it.
    //
    // Why three channels: the page-level response listener only sees the
    // keep-in-mind-messages JSON; the actual bill request is invisible to it
    // in current runs. DOWNLOAD BILL spawns an about:blank popup (long-known
    // behavior, see closeCurrentContext note below), so the bill request
    // likely fires from the popup's network stack now, OR Chrome treats the
    // response as a native download. We arm all three concurrently and let
    // whichever fires first win:
    //   (1) main-page response listener (legacy: JSON envelope w/ base64 PDF)
    //   (2) popup-page response listener (attach via browser.on targetcreated)
    //   (3) CDP native-download listener (file lands on disk in __downloadPath)
    //
    // Diagnostic logging is liberal here so the next test run pinpoints which
    // channel actually delivers the bill.
    await page.waitForSelector(dashboardSelectors.downloadBillButtonSelector, {visible: true, timeout: 30000});
    debug(`[${loginDetails.online_access_username}]: DOWNLOAD BILL button found`);

    // Diagnostic: what did the selector actually match?
    const buttonInfo = await page.evaluate((sel) => {
        const els = Array.from(document.querySelectorAll(sel));
        return els.map(el => ({
            tag: el.tagName,
            id: el.id || null,
            className: el.className || null,
            text: (el.textContent || '').trim().slice(0, 80),
            disabled: !!el.disabled,
            href: el.href || null,
            target: el.target || null,
            visible: el.offsetWidth > 0 && el.offsetHeight > 0,
        }));
    }, dashboardSelectors.downloadBillButtonSelector);
    debug(`[${loginDetails.online_access_username}]: download button matches: ${JSON.stringify(buttonInfo)}`);

    const observed = []; // every documentretrieval response, across all targets
    const cleanups = [];

    // (1) main-page response listener — diagnostics + legacy capture
    const onMainResponse = (r) => {
        const url = r.url();
        if (!url.includes(dashboardSelectors.billIsBeingDownloadedApiPath)) return;
        const info = {
            source: 'main',
            status: r.status(),
            contentType: r.headers()['content-type'] || '',
            url,
        };
        observed.push(info);
        debug(`[${loginDetails.online_access_username}]: docretrieval(main) ${info.status} ${info.contentType} ${url}`);
    };
    page.on('response', onMainResponse);
    cleanups.push(() => { try { page.off('response', onMainResponse); } catch (_) {} });

    // (2) popup-page response listener — attach to any new page target opened
    // after this point. Resolves popupBillResponseDeferred when a non-message
    // bill response is seen on the popup.
    let resolvePopupBillResponse;
    const popupBillResponseDeferred = new Promise((resolve) => { resolvePopupBillResponse = resolve; });
    const browser = await browserHelper.getBrowserInstance();
    const onTargetCreated = async (target) => {
        if (target.type() !== 'page') return;
        const initialUrl = target.url() || '(empty)';
        debug(`[${loginDetails.online_access_username}]: target created: ${initialUrl}`);
        let popupPage;
        try {
            popupPage = await target.page();
        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: target.page() failed: ${e.message}`);
            return;
        }
        if (!popupPage) return;
        const onPopupResponse = (r) => {
            const url = r.url();
            if (!url.includes(dashboardSelectors.billIsBeingDownloadedApiPath)) return;
            const info = {
                source: 'popup',
                status: r.status(),
                contentType: r.headers()['content-type'] || '',
                url,
            };
            observed.push(info);
            debug(`[${loginDetails.online_access_username}]: docretrieval(popup) ${info.status} ${info.contentType} ${url}`);
            if (!url.includes('download-message') && r.status() === 200) {
                resolvePopupBillResponse(r);
            }
        };
        popupPage.on('response', onPopupResponse);
        cleanups.push(() => { try { popupPage.off('response', onPopupResponse); } catch (_) {} });
    };
    browser.on('targetcreated', onTargetCreated);
    cleanups.push(() => { try { browser.off('targetcreated', onTargetCreated); } catch (_) {} });

    // (3) native-download listener via CDP — inlined (rather than calling
    // browserHelper.expectDownload) so we own the teardown. expectDownload's
    // 60s timer + CDP listeners are closure-scoped with no external cancel,
    // so when the main/popup channel won the race quickly its listeners
    // would linger for the rest of the 60s and fire inside the next account's
    // session. Inlining lets us push the cleanup into `cleanups` and release
    // the listeners the moment our race resolves.
    let resolveNativeDownload;
    const nativeDownloadPromise = new Promise((resolve) => { resolveNativeDownload = resolve; });
    if (browserHelper.__browserCdp) {
        let capturedGuid = null;
        let suggestedFilename = null;
        const onWillBegin = (e) => {
            if (capturedGuid) return; // first download wins
            capturedGuid = e.guid;
            suggestedFilename = e.suggestedFilename;
            debug(`[${loginDetails.online_access_username}]: native download began: guid=${e.guid} file=${e.suggestedFilename}`);
        };
        const onProgress = (e) => {
            if (e.guid !== capturedGuid) return;
            if (e.state === 'completed') {
                debug(`[${loginDetails.online_access_username}]: native download completed: ${suggestedFilename}`);
                resolveNativeDownload(suggestedFilename);
            } else if (e.state === 'canceled') {
                debug(`[${loginDetails.online_access_username}]: native download canceled`);
                resolveNativeDownload(null);
            }
        };
        browserHelper.__browserCdp.on('Browser.downloadWillBegin', onWillBegin);
        browserHelper.__browserCdp.on('Browser.downloadProgress', onProgress);
        cleanups.push(() => {
            try { browserHelper.__browserCdp.off('Browser.downloadWillBegin', onWillBegin); } catch (_) {}
            try { browserHelper.__browserCdp.off('Browser.downloadProgress', onProgress); } catch (_) {}
            // Resolve to null so any awaiter on this promise unblocks (the race
            // doesn't await it post-cleanup, but be defensive).
            resolveNativeDownload(null);
        });
    } else {
        // No CDP session — resolve to null so the race ignores this channel.
        resolveNativeDownload(null);
    }

    // Main-page bill response promise (legacy path).
    const mainBillResponsePromise = page.waitForResponse(
        r =>
            r.url().includes(dashboardSelectors.billIsBeingDownloadedApiPath) &&
            !r.url().includes('download-message') &&
            r.status() === 200,
        {timeout: 60000}
    ).catch(e => {
        debug(`[${loginDetails.online_access_username}]: main waitForResponse settled: ${e.message}`);
        return null;
    });

    // Trigger the click. Listeners are already armed.
    debug(`[${loginDetails.online_access_username}]: Clicking DOWNLOAD BILL`);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.downloadBillButtonSelector);

    // Race the three channels.
    const winner = await Promise.race([
        mainBillResponsePromise.then(r => r ? {kind: 'main', response: r} : null),
        popupBillResponseDeferred.then(r => ({kind: 'popup', response: r})),
        nativeDownloadPromise.then(f => f ? {kind: 'native', filename: f} : null),
    ]).catch(e => {
        debug(`[${loginDetails.online_access_username}]: race error: ${e.message}`);
        return null;
    });

    // Tear down listeners
    for (const c of cleanups) c();

    if (!winner) {
        const list = observed.map(o => `  [${o.source}] ${o.status} ${o.contentType} ${o.url}`).join('\n');
        throw new Error(
            `Account ${accountNumber}: no bill captured via main, popup, or native-download channels. Observed:\n${list || '  (none)'}`
        );
    }
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill captured via ${winner.kind} channel`);

    // Step 6 & 7: extract billDate and resolve PDF bytes per channel.
    let pdfBuffer;
    let billDate;
    if (winner.kind === 'native') {
        // File is already on disk in __downloadPath. Read it, derive billDate
        // from the suggested filename if possible, otherwise fall back to today.
        const onDiskPath = path.join(FINAL_DOWNLOAD_DIR, winner.filename);
        pdfBuffer = await fs.readFile(onDiskPath);
        if (!isPdf(pdfBuffer)) {
            throw new Error(`Account ${accountNumber}: native download is not a PDF (file=${winner.filename}, ${pdfBuffer.length} bytes, head=${head(pdfBuffer, 16)})`);
        }
        const dateInName = winner.filename.match(/(\d{8})/);
        if (dateInName) {
            billDate = dateInName[1];
        } else {
            const now = new Date();
            billDate = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
            debug(`[${loginDetails.online_access_username}]: no billDate in filename ${winner.filename}, falling back to today: ${billDate}`);
        }
        // Remove the original drop so the rename below doesn't leave duplicates.
        try { await fs.unlink(onDiskPath); } catch (_) {}
    } else {
        const downloadUrl = winner.response.url();
        const billDateMatch = downloadUrl.match(/billDate=(\d{8})/);
        if (!billDateMatch) {
            throw new Error(`Account ${accountNumber}: Could not extract billDate from download URL: ${downloadUrl}`);
        }
        billDate = billDateMatch[1];
        debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | billDate from URL: ${billDate}`);
        // Body may be raw PDF, gzipped PDF, or JSON-envelope w/ base64 PDF.
        pdfBuffer = await getPdfBuffer(page, winner.response, accountNumber);
    }

    const billFileName = `${company}_${accountNumber}_${billDate}.pdf`;
    const finalFilePath = path.join(FINAL_DOWNLOAD_DIR, billFileName);
    await fs.writeFile(finalFilePath, pdfBuffer);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | saved as ${billFileName} (${pdfBuffer.length} bytes)`);

    await randomSleepDuration(debug, 2, 5);
    // NOTE: do not call browserHelper.closeAboutBlankPages() here. It iterates
    // pages across ALL browser contexts and would close Chrome's startup tab
    // alongside the about:blank tab DOWNLOAD BILL spawns. After
    // closeCurrentContext() runs at the end of the login the browser then has
    // no remaining tabs and exits, breaking every subsequent login.
    // closeCurrentContext() will tear down any about:blank tabs in *this*
    // context anyway, so the cleanup is redundant here.
}

/**
 * Per-account flow for the alternate "FPL Northwest FL" layout:
 *  1. Navigate to the select-account lander
 *  2. Click the matching account number link -> navigates to account summary
 *  3. Click VIEW BILL -> navigates to view-bill page (may show a solar promo modal)
 *  4. Click DOWNLOAD BILL -> fires GET to .../accountservices/account/{acct}/downloadPdf
 *  5. Capture the response -- it returns application/pdf directly
 *  6. Extract billDate (MM-DD-YYYY in URL) and write to disk as YYYYMMDD
 */
async function downloadBillForAccountAlternate(page, accountNumber) {
    const FINAL_DOWNLOAD_DIR = browserHelper.__downloadPath;
    const cleanAccountNumber = accountNumber.replace(/-/g, "");

    // Step 1: Navigate to the select-account lander
    await page.goto(altDashboardSelectors.landerUrl, {waitUntil: 'networkidle2'});
    debug(`[${loginDetails.online_access_username}]: alt lander loaded`);
    await randomSleepDuration(debug, 2, 4);

    // Step 2: Click the account number link by text content
    const accountClicked = await page.evaluate((acct) => {
        const links = Array.from(document.querySelectorAll('a'));
        const target = links.find(l => l.textContent.trim() === acct);
        if (target) { target.click(); return true; }
        return false;
    }, cleanAccountNumber);
    if (!accountClicked) {
        throw new Error(`Account ${accountNumber}: link not found on alt lander`);
    }
    await page.waitForNavigation({waitUntil: 'networkidle2', timeout: 60000});
    debug(`[${loginDetails.online_access_username}]: alt navigated to account summary`);
    await randomSleepDuration(debug, 3, 5);

    // Step 3: Click VIEW BILL
    const navigationPromise = page.waitForNavigation({waitUntil: 'networkidle2', timeout: 60000});
    const viewBillClicked = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const viewBillBtn = buttons.find(b => b.textContent.trim().match(/view\s*bill/i));
        if (viewBillBtn) { viewBillBtn.click(); return true; }
        return false;
    });
    if (!viewBillClicked) {
        throw new Error(`Account ${accountNumber}: alt VIEW BILL button not found`);
    }
    await navigationPromise;
    await randomSleepDuration(debug, 3, 5);

    // Step 3.5: Dismiss the "Go solar" modal if it appears
    await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const noThanks = buttons.find(b => b.textContent.trim().match(/no,?\s*thanks/i));
        if (noThanks) noThanks.click();
    });
    await randomSleepDuration(debug, 1, 2);

    // Step 4: Click DOWNLOAD BILL and capture the PDF response
    const [, response] = await Promise.all([
        page.evaluate((id) => {
            const byId = document.getElementById(id);
            if (byId) { byId.click(); return; }
            const els = Array.from(document.querySelectorAll('a, button'));
            const dl = els.find(e => e.textContent.trim().match(/download\s*bill/i));
            if (dl) dl.click();
        }, altDashboardSelectors.downloadBillButtonId),
        page.waitForResponse(
            r =>
                r.url().includes(altDashboardSelectors.downloadPdfApiPath) &&
                r.url().includes(altDashboardSelectors.downloadPdfApiSuffix) &&
                r.status() === 200,
            {timeout: 60000}
        ),
    ]);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | alt bill download triggered`);

    // Step 5: Extract billDate from URL (MM-DD-YYYY -> YYYYMMDD)
    const downloadUrl = response.url();
    const billDateMatch = downloadUrl.match(/billDate=(\d{2})-(\d{2})-(\d{4})/);
    if (!billDateMatch) {
        throw new Error(`Account ${accountNumber}: Could not extract billDate from alt URL: ${downloadUrl}`);
    }
    const billDate = `${billDateMatch[3]}${billDateMatch[1]}${billDateMatch[2]}`;
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | alt billDate: ${billDate}`);

    // Step 6: Write the PDF
    const pdfBuffer = await response.buffer();
    if (!isPdf(pdfBuffer)) {
        const ct = response.headers()['content-type'] || '';
        throw new Error(
            `Account ${accountNumber}: alt downloadPdf response is not a PDF (content-type=${ct}, ${pdfBuffer.length} bytes, head=${head(pdfBuffer, 16)})`
        );
    }
    const billFileName = `${company}_${accountNumber}_${billDate}.pdf`;
    const finalFilePath = path.join(FINAL_DOWNLOAD_DIR, billFileName);
    await fs.writeFile(finalFilePath, pdfBuffer);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | saved as ${billFileName} (${pdfBuffer.length} bytes)`);

    await randomSleepDuration(debug, 2, 5);
    // NOTE: do not call browserHelper.closeAboutBlankPages() here. It iterates
    // pages across ALL browser contexts and would close Chrome's startup tab
    // alongside the about:blank tab DOWNLOAD BILL spawns. After
    // closeCurrentContext() runs at the end of the login the browser then has
    // no remaining tabs and exits, breaking every subsequent login.
    // closeCurrentContext() will tear down any about:blank tabs in *this*
    // context anyway, so the cleanup is redundant here.
}

/**
 * Resolve a PDF buffer for the bill.
 * Tries (1) the captured response body,
 * (2) gunzipping the body if it's gzipped,
 * (3) parsing as JSON and base64-decoding data.bytes (current FPL behavior).
 * Throws with full diagnostic info if none yield a %PDF.
 */
async function getPdfBuffer(page, response, accountNumber) {
    const username = loginDetails.online_access_username;
    const direct = await response.buffer();
    const ct = response.headers()['content-type'] || '';
    const ce = response.headers()['content-encoding'] || '';
    const directInfo = describeBytes(direct, ct, ce);
    debug(`[${username}]: documentretrieval response ${directInfo.summary}`);

    if (isPdf(direct)) return direct;

    if (direct && direct.length >= 2 && direct[0] === 0x1f && direct[1] === 0x8b) {
        try {
            const unzipped = zlib.gunzipSync(direct);
            debug(`[${username}]: gunzipped body to ${unzipped.length} bytes, head=${head(unzipped, 16)}`);
            if (isPdf(unzipped)) return unzipped;
        } catch (e) {
            debug(`[${username}]: gunzip failed: ${e.message}`);
        }
    }

    // FPL now wraps the bill PDF in a JSON envelope: { data: { bytes: <base64 PDF> } }
    if (ct.includes('application/json')) {
        try {
            const json = JSON.parse(direct.toString('utf8'));
            const b64 = json && json.data && json.data.bytes;
            if (typeof b64 === 'string' && b64.length > 0) {
                const decoded = Buffer.from(b64, 'base64');
                debug(`[${username}]: decoded JSON.data.bytes to ${decoded.length} bytes, head=${head(decoded, 16)}`);
                if (isPdf(decoded)) return decoded;
            }
        } catch (e) {
            debug(`[${username}]: JSON parse failed: ${e.message}`);
        }
    }

    throw new Error(
        `Account ${accountNumber}: response from documentretrieval is not a PDF. ${directInfo.summary}. Sample: ${directInfo.sample}`
    );
}

function isPdf(buf) {
    return !!buf && buf.length >= 4 && buf.slice(0, 4).toString() === '%PDF';
}

function head(buf, n) {
    return buf.slice(0, n).toString('hex');
}

function describeBytes(buf, contentType, contentEncoding) {
    const len = buf ? buf.length : 0;
    const headHex = buf ? head(buf, 16) : '';
    const sample = buf
        ? buf.slice(0, 300).toString('utf8').replace(/[^\x20-\x7e]/g, '?')
        : '<empty>';
    return {
        summary: `content-type=${contentType} content-encoding=${contentEncoding} ${len} bytes head=${headHex}`,
        sample,
    };
}

main();
