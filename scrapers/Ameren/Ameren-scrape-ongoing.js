require("dotenv").config();
const debug = require('debug')('ep-scraper:ameren');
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

const vendor = getCompanyNameFromFile(__filename);

// ─── Ameren has two utility company IDs ──────────────────────────────────────
// 107 = Ameren Illinois
//  43 = Ameren Missouri
// Both share the same web portal at ameren.com with a single login.
// The state selector on the site is cosmetic — all accounts are visible
// regardless of which state is selected.
const UTILITY_COMPANY_IDS = [107, 43];

// ─── Verified via Chrome inspection on 2026-04-04 / 2026-04-15 ──────────────
//
// Site: Server-rendered SPA at ameren.com, cookie-based auth (ForgeRock EIAM)
//
// Standard login flow (no 2FA):
//   URL: https://www.ameren.com/account/login  (redirects to /login-page/)
//   1. Fill #txtSignInEmail (Email), #txtPassword (Password)
//   2. Click #btnLogin (<a> tag, class btn-success; __clickUsingEvaluate handles it)
//   3. Success: lands on /account/prot/home-page, page shows "My Service Accounts"
//
// 2FA login flow (utilities02@energyprint.com, energy@highlandfleets.com):
//   Same steps 1-2, then:
//   3. App navigates to /login-page/auth/geolocation — browser reports location
//      (bypassed via page.setGeolocation + context.overridePermissions)
//   4. App navigates to /login-page/auth/choose-otp-mode — two buttons:
//      "Send Text" and "Send Email" (selector: button.mode-btn, matched by text)
//   5. Click "Send Email" → app navigates to /login-page/auth/verify-otp
//      Email arrives at utilities@energyprint.com inbox JSON file.
//   6. verify-otp page has 6 inputs (input.form-control). Set value of the first
//      (maxLength=6) via native HTMLInputElement setter + dispatch 'input' event;
//      Angular distributes digits across all 6 boxes automatically.
//   7. Click "Submit Verification Code" button (button text matches /Submit/i)
//   8. Success: redirects to /account/prot/home-page
//
// Per-account flow (all accounts share one login):
//   1. Navigate to https://www.ameren.com/account/prot/home-page
//   2. Search for account number in #account-selector-search, click search button
//   3. Click "Account Dashboard" button (a.select-account-desktop) on the matching card
//   4. On dashboard, click "Billing" link (href="/account/prot/billing")
//   5. On billing page, read due date from p.no-bottom-margin (format "Due on MMM DD, YYYY")
//   6. Intercept window.open, click "View Bill" (a[href*="ViewBill"], target=_blank)
//      → URL: /api/sitecore/Billing/ViewBill (returns PDF using session cookie)
//   7. Fetch PDF via page.evaluate(fetch(url, {credentials:'include'}))
//   8. Save as Ameren_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://www.ameren.com/account/login";
const HOME_PAGE_URL = "https://www.ameren.com/account/prot/home-page";
const BILLING_URL = "https://www.ameren.com/account/prot/billing";
const VIEW_BILL_URL = "/api/sitecore/Billing/ViewBill";

// ─── 2FA configuration ────────────────────────────────────────────────────────
// Accounts that require email-based 2FA (ForgeRock adaptive auth).
// After login they go through /login-page/auth/geolocation → choose-otp-mode
// → verify-otp before landing on the home page.
const TWO_FA_USERNAMES = new Set([
    'utilities02@energyprint.com',
    'energy@highlandfleets.com',
]);

// Inbox JSON shared across 2FA scrapers. The OTP email is sent to
// utilities02@energyprint.com / forwarded to utilities@energyprint.com.
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');

// Fake geolocation (Springfield, IL — Ameren Illinois service territory).
// Ameren's ForgeRock EIAM uses browser geolocation for risk assessment;
// without it the /login-page/auth/geolocation step stalls indefinitely.
const AMEREN_ORIGIN = 'https://www.ameren.com';
const GEO_COORDS = { latitude: 39.7837304, longitude: -89.6998065, accuracy: 50 };

// How long to poll the inbox for the OTP code after triggering the email send.
const OTP_POLL_INTERVAL_MS = 10_000;   // 10 s between checks
const OTP_MAX_WAIT_MS      = 120_000;  // 2 min total

// ─── Optional HISTORY MODE ───────────────────────────────────────────────────
// CLI args (after `node script.js`) are treated as account numbers. When any
// are provided, the scraper runs in HISTORY MODE:
//   * Every CLI-provided account is pushed onto every login's
//     uniqueAccount.acct_nums so we're always looking for it (regardless of
//     the DB's view of which login owns which accounts).
//   * When processing an account that appears in the CLI args, the scraper
//     downloads ALL available invoices on the billing page (past bills
//     history) instead of just the most recent. Accounts NOT in the args
//     still follow the normal latest-only flow.
// With no args the scraper behaves exactly as before.
//
// Account numbers may be passed with or without dashes; matches are done on
// the dash-stripped form (Ameren's data-index on the account card is also
// stripped of dashes).
const HISTORY_ACCT_NUMS_RAW = process.argv.slice(2).filter(a => /^[A-Za-z0-9][\w-]*$/.test(a));
const HISTORY_ACCT_SET = new Set(HISTORY_ACCT_NUMS_RAW.map(a => String(a).replace(/-/g, '')));
const HISTORY_MODE = HISTORY_ACCT_NUMS_RAW.length > 0;
if (HISTORY_MODE) {
    debug(`HISTORY MODE enabled for account numbers: ${HISTORY_ACCT_NUMS_RAW.join(', ')}`);
}

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    __clickUsingEvaluate: true,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#txtSignInEmail',
    passwordSelector: '#txtPassword',
    // #btnLogin is an <a> tag (not a real button); __clickUsingEvaluate handles it
    loginButtonSelector: '#btnLogin',
    // After login, lands on /account/prot/home-page with account cards
    loginSuccessSelector: '#account-selector-search',
    badCredentialsSelector: '.alert-danger, .validation-summary-errors',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── 2FA login helpers ────────────────────────────────────────────────────────

// Full login flow for accounts that require email-based 2FA.
// Replaces browserHelper.logIn() for TWO_FA_USERNAMES.
async function logInWithTwoFA(page, ld) {
    const { online_access_username: username } = ld;

    // Grant geolocation permission and set a fake position so the
    // /login-page/auth/geolocation step resolves automatically.
    const context = page.browserContext();
    await context.overridePermissions(AMEREN_ORIGIN, ['geolocation']);
    await page.setGeolocation(GEO_COORDS);
    debug(`[${username}] Geolocation set to Springfield IL`);

    // Navigate to login page and fill credentials.
    await page.goto(ld.loginUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(ld.usernameSelector, { timeout: 30000 });

    await page.click(ld.usernameSelector, { clickCount: 3 });
    await page.type(ld.usernameSelector, username, { delay: 50 });
    await page.waitForSelector(ld.passwordSelector);
    await page.type(ld.passwordSelector, ld.online_access_password, { delay: 50 });

    // #btnLogin is an <a> tag — click via evaluate.
    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.click();
    }, ld.loginButtonSelector);
    debug(`[${username}] Credentials submitted, waiting for post-login navigation...`);

    // Wait until the app reaches the OTP-mode selector or the home page.
    // The geolocation step (/login-page/auth/geolocation) is transparent because
    // we set the fake coords above.
    await page.waitForFunction(() => {
        const url = window.location.href;
        return url.includes('/login-page/auth/choose-otp-mode')
            || url.includes('/account/prot/');
    }, { timeout: 90000, polling: 1000 });

    if (page.url().includes('/login-page/auth/choose-otp-mode')) {
        debug(`[${username}] OTP mode selector reached — handling 2FA...`);
        await handleOtpFlow(page, username);
    }

    // Final guard: confirm we landed on the authenticated home page.
    await page.waitForSelector('#account-selector-search', { timeout: 60000 });
    debug(`[${username}] 2FA login complete`);
}

// On the choose-otp-mode page: click "Send Email", wait for the code to arrive
// in the inbox JSON, then enter it on the verify-otp page and submit.
async function handleOtpFlow(page, username) {
    // ── 1. Click "Send Email" ─────────────────────────────────────────────────
    await page.waitForSelector('button.mode-btn', { timeout: 15000 });

    // Snapshot any codes already in the inbox so we only react to fresh ones.
    const preExistingCodes = await snapshotInboxCodes();
    debug(`[${username}] Pre-existing OTP codes in inbox: ${preExistingCodes.size}`);

    const emailClicked = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button.mode-btn'));
        const btn = btns.find(b => b.textContent.trim() === 'Send Email');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!emailClicked) throw new Error('Could not find "Send Email" button on choose-otp-mode page');

    // ── 2. Wait for navigation to verify-otp ─────────────────────────────────
    await page.waitForFunction(() =>
        window.location.href.includes('/login-page/auth/verify-otp'),
        { timeout: 30000 }
    );
    debug(`[${username}] OTP email sent — polling inbox for code...`);

    // ── 3. Poll inbox for new code (up to 2 min) ──────────────────────────────
    const code = await waitForNewOtpCode(username, preExistingCodes);
    if (!code) throw new Error(`[${username}] OTP code not received in inbox within ${OTP_MAX_WAIT_MS / 1000}s`);
    debug(`[${username}] OTP code received: ${code}`);

    // ── 4. Enter the code ─────────────────────────────────────────────────────
    // The first input.form-control has maxLength=6. Setting its value via the
    // native HTMLInputElement setter and dispatching an 'input' event causes
    // Angular to distribute the digits across all 6 individual digit boxes.
    await page.waitForSelector('input.form-control', { timeout: 30000 });
    await page.evaluate((otp) => {
        const input = document.querySelector('input.form-control');
        if (!input) throw new Error('OTP input not found on verify-otp page');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, otp);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, code);
    await new Promise(r => setTimeout(r, 1000)); // let Angular finish updating

    // ── 5. Submit ─────────────────────────────────────────────────────────────
    const submitted = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => /Submit/i.test(b.textContent));
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!submitted) throw new Error('Could not find "Submit Verification Code" button on verify-otp page');
    debug(`[${username}] OTP submitted`);
}

// Return a Set of all Ameren OTP codes currently in the inbox JSON.
async function snapshotInboxCodes() {
    const codes = new Set();
    try {
        const raw = await fs.readFile(INBOX_JSON_PATH, 'utf8');
        const emails = safeParseInboxJson(raw);
        for (const e of emails) {
            const c = extractAmerenOtpCode(e);
            if (c) codes.add(c);
        }
    } catch (e) {
        debug(`snapshotInboxCodes: ${e.message}`);
    }
    return codes;
}

// Poll the inbox JSON until a code appears that isn't in preExistingCodes.
async function waitForNewOtpCode(username, preExistingCodes) {
    const deadline = Date.now() + OTP_MAX_WAIT_MS;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, OTP_POLL_INTERVAL_MS));
        try {
            const raw = await fs.readFile(INBOX_JSON_PATH, 'utf8');
            const emails = safeParseInboxJson(raw);
            for (const e of emails) {
                const c = extractAmerenOtpCode(e);
                if (c && !preExistingCodes.has(c)) return c;
            }
        } catch (e) {
            debug(`[${username}] waitForNewOtpCode read error: ${e.message}`);
        }
        debug(`[${username}] No new OTP code yet, retrying in ${OTP_POLL_INTERVAL_MS / 1000}s...`);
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

// Extract a 6-digit OTP code from an Ameren verification email object.
// Returns the code string, or null if this email doesn't contain one.
function extractAmerenOtpCode(email) {
    const subject = email.subject || '';
    if (!subject.includes('Ameren Security Verification Code')) return null;
    const body = email.bodyText || email.bodyPreview || '';
    const m = body.match(/Your Ameren Security Verification Code is:\s*\r?\n\r?\n(\d{6})/);
    return m ? m[1] : null;
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // Gather accounts from both Ameren Illinois (107) and Ameren Missouri (43)
    let allAcctNums = [];
    let allUniqueAccounts = [];

    for (const utilityId of UTILITY_COMPANY_IDS) {
        const { uniqueAccounts, acctNums } = await getAccounts(utilityId);
        allAcctNums = allAcctNums.concat(acctNums);
        allUniqueAccounts = allUniqueAccounts.concat(uniqueAccounts);
    }

    // HISTORY MODE: always push the CLI-provided account numbers onto every
    // uniqueAccount.acct_nums so we're guaranteed to look for them — even if
    // the DB doesn't currently associate them with any login. They're also
    // added to the flat allAcctNums list so any fallback that uses the flat
    // list (see loginAcctNums initialization below) still sees them.
    if (HISTORY_MODE) {
        for (const acct of allUniqueAccounts) {
            acct.acct_nums = acct.acct_nums || [];
            for (const histAcct of HISTORY_ACCT_NUMS_RAW) {
                if (!acct.acct_nums.includes(histAcct)) {
                    acct.acct_nums.push(histAcct);
                }
            }
        }
        for (const histAcct of HISTORY_ACCT_NUMS_RAW) {
            if (!allAcctNums.includes(histAcct)) {
                allAcctNums.push(histAcct);
            }
        }
    }

    // Deduplicate logins — both IDs share the same login
    const seenLogins = new Set();
    const dedupedAccounts = [];
    for (const acct of allUniqueAccounts) {
        const key = acct.online_access_username + '|' + acct.online_access_password;
        if (!seenLogins.has(key)) {
            seenLogins.add(key);
            dedupedAccounts.push(acct);
        }
    }

    // Collect all acct_nums across both utility IDs for each login
    const loginAcctNums = {};
    for (const acct of allUniqueAccounts) {
        const key = acct.online_access_username + '|' + acct.online_access_password;
        if (!loginAcctNums[key]) loginAcctNums[key] = [];
        loginAcctNums[key] = loginAcctNums[key].concat(acct.acct_nums || []);
    }

    debug(`${allAcctNums.length} total account numbers across ${dedupedAccounts.length} login(s)`);

    for (const loginAccount of dedupedAccounts) {
        const key = loginAccount.online_access_username + '|' + loginAccount.online_access_password;
        const acctNums = [...new Set(loginAcctNums[key] || allAcctNums)];

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            });

            if (TWO_FA_USERNAMES.has(loginDetails.online_access_username)) {
                await logInWithTwoFA(browserHelper.page, loginDetails);
            } else {
                await browserHelper.logIn(loginDetails);
            }
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    for (const acctNum of acctNums) {
        const acctNumNoDash = String(acctNum).replace(/-/g, '');
        const isHistory = HISTORY_MODE && HISTORY_ACCT_SET.has(acctNumNoDash);
        debug(`[${online_access_username}] Processing account: ${acctNum}${isHistory ? ' (HISTORY — all invoices)' : ''}`);
        try {
            if (isHistory) {
                await downloadAllForAccount(page, String(acctNum), online_access_username);
            } else {
                await downloadForAccount(page, String(acctNum), online_access_username);
            }
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Shared navigation: home → search → dashboard → billing page ─────────────
// Used by both the single-bill (ongoing) and all-bills (HISTORY) flows.
async function navigateToBillingPage(page, acctNum, username) {
    // ── 1. Go to home page to search for account ─────────────────────────────
    debug(`[${username}][${acctNum}] Navigating to home page...`);
    await page.goto(HOME_PAGE_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('#account-selector-search', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 2. Search for the account number ─────────────────────────────────────
    debug(`[${username}][${acctNum}] Searching for account...`);

    // Clear search box by triple-clicking then typing over it
    await page.click('#account-selector-search', { clickCount: 3 });
    await randomSleepDuration(debug, 0.5, 1);
    await page.type('#account-selector-search', acctNum, { delay: 50 });
    await randomSleepDuration(debug, 1, 2);

    // Submit search via Enter key (more reliable than clicking the button)
    await page.keyboard.press('Enter');
    await randomSleepDuration(debug, 2, 3);

    // ── 3. Click "Account Dashboard" on the matching card ────────────────────
    // Account numbers in data-index have no dashes
    const acctNumNoDash = acctNum.replace(/-/g, '');
    debug(`[${username}][${acctNum}] Looking for card with data-index="${acctNumNoDash}"...`);

    // Wait for account cards to appear
    await page.waitForSelector('.select-account-desktop', { timeout: 15000 });

    const found = await page.evaluate((targetIndex) => {
        // Try exact match on data-index first
        const exactLink = document.querySelector(`a.select-account-desktop[data-index="${targetIndex}"]`);
        if (exactLink) return 'exact: ' + targetIndex;
        // Fallback: check if only one result from search
        const allLinks = document.querySelectorAll('a.select-account-desktop');
        if (allLinks.length === 1) return 'single: ' + allLinks[0].getAttribute('data-index');
        return null;
    }, acctNumNoDash);

    if (!found) {
        throw new Error(`Account card not found for ${acctNum} (data-index=${acctNumNoDash})`);
    }
    debug(`[${username}][${acctNum}] Found Account Dashboard: ${found}`);

    // ── 4. Click Account Dashboard and wait for dashboard navigation ─────────
    // Use Promise.all to avoid race between click and navigation
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }),
        page.evaluate((targetIndex) => {
            const link = document.querySelector(`a.select-account-desktop[data-index="${targetIndex}"]`)
                      || document.querySelector('a.select-account-desktop');
            if (link) link.click();
        }, acctNumNoDash),
    ]);
    await randomSleepDuration(debug, 2, 3);

    // ── 5. Click "Billing" link ──────────────────────────────────────────────
    debug(`[${username}][${acctNum}] Clicking Billing...`);
    await page.waitForSelector('a[href="/account/prot/billing"]', { timeout: 15000 });

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }),
        page.evaluate(() => {
            const billingLink = document.querySelector('a[href="/account/prot/billing"]');
            if (billingLink) billingLink.click();
        }),
    ]);
    await randomSleepDuration(debug, 2, 3);

    // Make sure at least one ViewBill link is present before returning.
    await page.waitForSelector('a[href*="ViewBill"]', { timeout: 15000 });
}

// ─── Navigate to an account's billing page and download the bill ─────────────
async function downloadForAccount(page, acctNum, username) {
    await navigateToBillingPage(page, acctNum, username);

    // ── 6. Read billing date from the billing page ───────────────────────────

    const dueDateStr = await page.evaluate(() => {
        // Look for "Due on MMM DD, YYYY" text
        const allP = document.querySelectorAll('p, span, div');
        for (const el of allP) {
            const text = el.textContent.trim();
            const match = text.match(/Due on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
            if (match) return match[0];
        }
        return null;
    });

    let billingDate = null;
    if (dueDateStr) {
        const match = dueDateStr.match(/Due on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
        if (match) {
            const months = { Jan:'01', Feb:'02', Mar:'03', Apr:'04', May:'05', Jun:'06',
                             Jul:'07', Aug:'08', Sep:'09', Oct:'10', Nov:'11', Dec:'12' };
            const mon = months[match[1]] || '00';
            const day = match[2].padStart(2, '0');
            const year = match[3];
            billingDate = `${year}${mon}${day}`;
        }
    }

    if (!billingDate) {
        debug(`[${username}][${acctNum}] No due date found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Due date: ${billingDate}`);

    // ── 7. Intercept window.open and click "View Bill" ───────────────────────
    // The View Bill link has target=_blank, so we intercept window.open to
    // capture the URL. But in this case, the href is a fixed API endpoint
    // that returns the PDF for the currently selected account via session cookie.
    // We can just fetch it directly.
    const pdfUrl = await page.evaluate(() => {
        const viewBillLink = document.querySelector('a[href*="ViewBill"]');
        return viewBillLink ? viewBillLink.href : null;
    });

    if (!pdfUrl) {
        debug(`[${username}][${acctNum}] View Bill link not found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] PDF URL: ${pdfUrl}`);

    // ── 8. Fetch PDF using session cookies ───────────────────────────────────
    let buffer;
    try {
        const base64 = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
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
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 9. Save file ─────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

// ─── HISTORY MODE: download ALL invoices visible on the billing page ─────────
// The Ameren billing page shows the current bill plus a Billing / Payment
// History section where each row has its own "View Bill" link. In the typical
// case each historical bill has a unique href (e.g. with a billRefNum or bill
// date query parameter) that can be fetched directly using the same session
// cookies the current-bill fetch uses. If the portal ever stops including
// per-bill query params in the href (i.e. every ViewBill link points at the
// same fixed endpoint and relies on click-triggered JS to pick the target
// bill), this function will still succeed but will deduplicate down to a
// single invoice — identical to the non-history flow.
async function downloadAllForAccount(page, acctNum, username) {
    await navigateToBillingPage(page, acctNum, username);

    // Some portal variants hide older bills behind a "View More" / "Show All"
    // affordance. Click any such control we can find before scraping, so we
    // pick up the full set of ViewBill links. Best-effort — ignore failures.
    try {
        await page.evaluate(() => {
            const matches = Array.from(document.querySelectorAll('a, button'))
                .filter(el => /view\s+more|show\s+all|view\s+all|more\s+bills|billing\s+history/i.test(el.textContent || ''));
            for (const el of matches) {
                try { el.click(); } catch (_) {}
            }
        });
        await randomSleepDuration(debug, 1, 2);
    } catch (_) { /* best-effort */ }

    // Scrape every ViewBill link on the page plus the closest date text we can
    // find in its ancestor chain. We deduplicate by absolute href — if the
    // portal uses identical hrefs for every bill, we'll end up with one entry.
    const bills = await page.evaluate(() => {
        const out = [];
        const seen = new Set();
        const links = Array.from(document.querySelectorAll('a[href*="ViewBill"]'));
        for (const a of links) {
            const url = a.href;
            if (seen.has(url)) continue;
            seen.add(url);

            // Walk up to 6 ancestors collecting text and matching the first
            // date we find. Preferred formats in priority order:
            //   1. "Due on MMM DD, YYYY"  (current bill card)
            //   2. "MMM DD, YYYY"         (history row date cell)
            //   3. "MM/DD/YYYY"           (alt history row)
            let parsed = null;
            let node = a;
            for (let i = 0; i < 6 && node && !parsed; i++) {
                const txt = (node.textContent || '').replace(/\s+/g, ' ');
                const m1 = txt.match(/Due on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
                const m2 = !m1 && txt.match(/([A-Za-z]{3,9})\s+(\d{1,2}),\s*(\d{4})/);
                const m3 = !m1 && !m2 && txt.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
                if (m1)       parsed = { kind: 'long',  a: m1[1], b: m1[2], c: m1[3] };
                else if (m2)  parsed = { kind: 'long',  a: m2[1], b: m2[2], c: m2[3] };
                else if (m3)  parsed = { kind: 'slash', a: m3[1], b: m3[2], c: m3[3] };
                node = node.parentElement;
            }
            out.push({ url, date: parsed });
        }
        return out;
    });

    if (!bills.length) {
        debug(`[${username}][${acctNum}] HISTORY: no ViewBill links found — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] HISTORY: found ${bills.length} unique ViewBill link(s)`);

    const MONTHS = {
        jan:'01', feb:'02', mar:'03', apr:'04', may:'05', jun:'06',
        jul:'07', aug:'08', sep:'09', oct:'10', nov:'11', dec:'12',
        january:'01', february:'02', march:'03', april:'04', june:'06',
        july:'07', august:'08', september:'09', october:'10',
        november:'11', december:'12',
    };

    for (let i = 0; i < bills.length; i++) {
        const bill = bills[i];

        // ── Derive YYYYMMDD from the parsed date, or fall back to a unique
        // placeholder so multiple undated bills don't overwrite each other.
        let billingDate = null;
        if (bill.date) {
            if (bill.date.kind === 'long') {
                const mon = MONTHS[bill.date.a.toLowerCase()] || null;
                if (mon) {
                    billingDate = `${bill.date.c}${mon}${String(bill.date.b).padStart(2, '0')}`;
                }
            } else if (bill.date.kind === 'slash') {
                billingDate = `${bill.date.c}${String(bill.date.a).padStart(2, '0')}${String(bill.date.b).padStart(2, '0')}`;
            }
        }
        if (!billingDate) {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const d = String(now.getDate()).padStart(2, '0');
            billingDate = `${y}${m}${d}-unknown${i}`;
            debug(`[${username}][${acctNum}] HISTORY: no date parsed for ${bill.url} — using placeholder ${billingDate}`);
        }

        // ── Fetch PDF via session cookies (same pattern as the single-bill flow).
        let buffer;
        try {
            debug(`[${username}][${acctNum}] HISTORY: fetching bill ${i + 1}/${bills.length} (${billingDate}): ${bill.url}`);
            const base64 = await page.evaluate(async (url) => {
                const res = await fetch(url, { credentials: 'include' });
                if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
                const ab = await res.arrayBuffer();
                const bytes = new Uint8Array(ab);
                let binary = '';
                const chunkSize = 8192;
                for (let i = 0; i < bytes.length; i += chunkSize) {
                    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
                }
                return btoa(binary);
            }, bill.url);
            buffer = Buffer.from(base64, 'base64');
        } catch (e) {
            debug(`[${username}][${acctNum}] HISTORY: fetch failed for bill ${i + 1}: ${e.message}`);
            continue;
        }

        if (!buffer || buffer.length < 1000) {
            debug(`[${username}][${acctNum}] HISTORY: PDF too small for bill ${i + 1} (${buffer?.length} bytes) — skipping`);
            continue;
        }

        const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
        const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
        await fs.writeFile(targetFilePath, buffer);
        debug(`[${username}][${acctNum}] HISTORY: saved ${targetFileName} (${buffer.length} bytes)`);

        await randomSleepDuration(debug, 1, 2);
    }
}

main();
