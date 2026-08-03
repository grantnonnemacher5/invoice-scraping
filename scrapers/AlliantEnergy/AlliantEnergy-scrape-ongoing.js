require("dotenv").config();
const debug = require('debug')('ep-scraper:alliantenergy');
const path = require('path');
const fs = require('fs').promises;
const https = require('https');
const { URL } = require('url');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Alliant Energy utility company id ──────────────────────────────────────
// Per the CSV all Alliant rows share utility_company_id = 183.
const UTILITY_COMPANY_ID = 183;

// ─── Verified via Chrome inspection on 2026-04-16 ───────────────────────────
//
// Site: Angular SPA hosted on Smart Energy Water (SEW) at
//       https://myaccount.alliantenergy.com/portal/#/…
//
// Standard login flow (no 2FA):
//   1. Goto https://myaccount.alliantenergy.com/portal/#/login
//   2. Fill #username and input[type="password"]
//   3. Click the Sign In <button> (matched by visible text "Sign In")
//   4. If lucky: redirected directly to #/dashboard.
//      Otherwise the app redirects to #/authentication (2FA challenge).
//
// 2FA flow (email, often triggered on a new device/IP):
//   URL: /portal/#/authentication
//   1. Two <input type="radio"> options: "Send a code to my email address…"
//      and "Send a text to my mobile number…". Click the EMAIL radio.
//   2. Click the "Next" button → triggers the OTP email.
//   3. Page updates to show six <input class="TFA"> digit boxes.
//      Important quirk: each box has maxLength=6 (not 1) and the app
//      distributes typed digits across the remaining boxes. Setting each
//      box's value individually (with the native HTMLInputElement setter +
//      input/change events) works reliably.
//   4. Click the "Submit" button.
//   5. On success the app returns to #/dashboard.
//
//   - Email sender: "Alliant Energy <noreply@myaccount.alliantenergy.com>"
//   - Subject: "Alliant Energy My Account Verification Request"
//   - Target inbox: "anastasia.gilday@energyprint.com" for the shared
//     `EPAlliant`/`EPAlliant2` logins. Those emails are pooled into
//     inbox-utilities_energyprint_com.json alongside the utilities mailbox.
//   - Code regex: /Please use this code to complete your login:\s*(\d{6})/
//   - Codes expire after 5 minutes; the Resend button is also 5-minute locked.
//   - Timestamp field in the inbox JSON: `receivedDateTime`
//     (note: `date` / `receivedAt` are null in this feed, unlike SaskEnergy)
//
// Per-account flow (all accounts share one login):
//   1. Goto #/dashboard
//   2. Click button#accountSelect → opens a dropdown of
//      `<li role="menuitem" value="{ACCT_NUM}"><a class="dropdown-item">…</a></li>`
//      entries. Accounts with multiple service addresses show up as multiple
//      <li>s all sharing the same `value` — clicking ANY of them loads the
//      shared billing history (verified for 3446440000 at 104 & 302 W LAKE ST).
//   3. Click the first matching <a> inside li[value="{ACCT_NUM}"].
//   4. Goto #/billinghistory
//   5. The first <tr> under the table is the most recent statement:
//      "MM/DD/YY\t$AMOUNT\tView". Parse the date, then click the row's
//      <a class="hyperlink"> to trigger `window.open(pdfUrl)`.
//   6. The pdfUrl lives on a separate signed domain:
//        https://secure8.i-doxs.net/ALLIANTENERGY/BillPopLogin.aspx
//          ?Account={internalAcct}&utc={...}&id={signature}
//          &docid={internalAcct}&format=pdf
//      The `id` param is a cryptographic HMAC, so cookies are not required.
//   7. Fetch the URL with Node's `https` module (CORS blocks in-page fetch
//      from myaccount.alliantenergy.com → secure8.i-doxs.net).
//   8. Save as AlliantEnergy_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL          = "https://myaccount.alliantenergy.com/portal/#/login";
const DASHBOARD_URL      = "https://myaccount.alliantenergy.com/portal/#/dashboard";
const BILLING_HIST_URL   = "https://myaccount.alliantenergy.com/portal/#/billinghistory";
const AUTH_URL_FRAGMENT  = "#/authentication";
const DASHBOARD_FRAGMENT = "#/dashboard";

// ─── 2FA configuration ───────────────────────────────────────────────────────
// Inbox JSON shared with Ameren / SaskEnergy etc. The poller aggregates
// messages from multiple energyprint.com mailboxes (including
// anastasia.gilday@energyprint.com, the Alliant 2FA recipient) into this
// single file.
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');

const OTP_POLL_INTERVAL_MS = 10_000;   // 10 s between inbox re-reads
const OTP_MAX_WAIT_MS      = 180_000;  // 3 min — email delivery is occasionally slow
const CODE_EXPIRY_MS       = 5 * 60_000;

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
    usernameSelector: '#username',
    passwordSelector: 'input[type="password"]',
    loginButtonSelector: 'button[aria-label="Click Here to Sign In"]',
    // After a successful login (with or without 2FA) we land on the dashboard,
    // which always contains the #accountSelect button.
    loginSuccessSelector: '#accountSelect',
    badCredentialsSelector: '.error, [role="alert"]',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Login helper (handles optional 2FA) ─────────────────────────────────────
async function logInWithOptional2FA(page, ld) {
    const { online_access_username: username } = ld;

    await page.goto(ld.loginUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(ld.usernameSelector, { timeout: 30000 });

    // Fill credentials.
    await page.evaluate((uSel, pSel, u, p) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const userEl = document.querySelector(uSel);
        const passEl = document.querySelector(pSel);
        if (userEl) {
            setter.call(userEl, u);
            userEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (passEl) {
            setter.call(passEl, p);
            passEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }, ld.usernameSelector, ld.passwordSelector, ld.online_access_username, ld.online_access_password);

    // Remember roughly when we submitted the login so the OTP poller can
    // discard any stale code that predates this run.
    const loginSubmitTime = Date.now();

    // Click "Sign In". The button is a MUI <button> with aria-label set.
    await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => /Sign In/i.test(b.textContent) || /Sign In/i.test(b.getAttribute('aria-label') || ''));
        if (btn) btn.click();
    });
    debug(`[${username}] Credentials submitted`);

    // Wait for either the dashboard (no 2FA) or the 2FA challenge page.
    await page.waitForFunction(
        (authFrag, dashFrag) => {
            const h = window.location.hash || window.location.href;
            return h.includes(authFrag) || h.includes(dashFrag);
        },
        { timeout: 60000, polling: 1000 },
        AUTH_URL_FRAGMENT,
        DASHBOARD_FRAGMENT,
    );

    if ((page.url() || '').includes(AUTH_URL_FRAGMENT)) {
        debug(`[${username}] 2FA challenge detected — running email OTP flow`);
        await handleTwoFactor(page, username, loginSubmitTime);
    } else {
        debug(`[${username}] No 2FA prompt — already on dashboard`);
    }

    // Final guard: confirm we landed on the authenticated dashboard.
    await page.waitForSelector(loginDetails.loginSuccessSelector, { timeout: 60000 });
    debug(`[${username}] Login complete`);
}

// Drive the Alliant 2FA challenge: pick "Send Email", wait for the code to
// arrive in the shared inbox JSON, enter it, and submit.
async function handleTwoFactor(page, username, loginSubmitTime) {
    // ── 1. Pick the Email radio, click Next ──────────────────────────────────
    await page.waitForFunction(() => {
        return !!Array.from(document.querySelectorAll('input[type="radio"]'))
            .find(r => { const lab = r.closest('label'); return lab && /email/i.test(lab.textContent); });
    }, { timeout: 30000, polling: 500 });

    const modeTriggered = await page.evaluate(() => {
        const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
        const emailRadio = radios.find(r => {
            const lab = r.closest('label');
            return lab && /email/i.test(lab.textContent);
        });
        if (!emailRadio) return false;
        emailRadio.click();
        const next = Array.from(document.querySelectorAll('button'))
            .find(b => /Next/i.test(b.textContent) && !b.disabled);
        if (!next) return false;
        next.click();
        return true;
    });
    if (!modeTriggered) throw new Error(`[${username}] Could not trigger email OTP send (radio or Next button missing)`);

    // Remember the moment we kicked off the email so we can filter stale codes.
    const otpRequestTime = Date.now();
    debug(`[${username}] Email OTP requested — polling inbox for a fresh code`);

    // ── 2. Wait for the 6-box TFA input to appear. ───────────────────────────
    await page.waitForSelector('input.TFA', { timeout: 30000 });

    // ── 3. Poll inbox for a new code, then enter + submit. ───────────────────
    // Codes expire in ~5 min and Resend is locked for ~5 min, so we retry the
    // Submit up to 3 times (fetching a fresh code each time if needed).
    const MAX_ATTEMPTS = 3;
    let submitted = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !submitted; attempt++) {
        const code = await waitForFreshOtpCode(username, otpRequestTime);
        if (!code) throw new Error(`[${username}] OTP code not received within ${OTP_MAX_WAIT_MS / 1000}s`);
        debug(`[${username}] Entering OTP code (attempt ${attempt})`);

        await page.evaluate((c) => {
            const inputs = Array.from(document.querySelectorAll('input.TFA'));
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            for (let i = 0; i < inputs.length && i < c.length; i++) {
                setter.call(inputs[i], c[i]);
                inputs[i].dispatchEvent(new Event('input', { bubbles: true }));
                inputs[i].dispatchEvent(new Event('change', { bubbles: true }));
            }
        }, code);

        await new Promise(r => setTimeout(r, 700));

        await page.evaluate(() => {
            const s = Array.from(document.querySelectorAll('button'))
                .find(b => /Submit/i.test(b.textContent) || /Submit/i.test(b.getAttribute('aria-label') || ''));
            if (s) s.click();
        });

        // Wait up to 15s for navigation to the dashboard OR for the page to
        // flag the code as expired / invalid.
        const result = await page.waitForFunction(
            (dashFrag) => {
                if ((window.location.href || '').includes(dashFrag)) return 'ok';
                const err = Array.from(document.querySelectorAll('.error, [role="alert"], .MuiFormHelperText-root'))
                    .map(e => e.textContent.trim())
                    .find(t => t && /expired|invalid|incorrect/i.test(t));
                if (err) return err;
                return false;
            },
            { timeout: 15000, polling: 500 },
            DASHBOARD_FRAGMENT,
        ).then(h => h.jsonValue()).catch(() => false);

        if (result === 'ok') {
            submitted = true;
            debug(`[${username}] OTP accepted`);
            break;
        }

        debug(`[${username}] OTP rejected (${result}); retrying with a newer code if available`);
        // Loop: waitForFreshOtpCode will return the NEWEST email received
        // after otpRequestTime, so if a newer code has arrived we'll pick it
        // up automatically.
    }

    if (!submitted) throw new Error(`[${username}] Failed to complete 2FA after ${MAX_ATTEMPTS} attempts`);
}

// Poll the inbox JSON for an Alliant OTP email received after `sinceMs`.
// Returns the freshest still-valid code, or null on timeout.
async function waitForFreshOtpCode(username, sinceMs) {
    const deadline = Date.now() + OTP_MAX_WAIT_MS;
    let lastSeenId = null;

    while (Date.now() < deadline) {
        const code = readLatestAlliantOtp(sinceMs);
        if (code && code.internetMessageId !== lastSeenId) {
            lastSeenId = code.internetMessageId;
            // Also guard against codes older than the 5-minute expiry window.
            const ageMs = Date.now() - code.receivedAtMs;
            if (ageMs < CODE_EXPIRY_MS - 30_000) {
                return code.value;
            }
            debug(`[${username}] OTP code found but ${Math.round(ageMs / 1000)}s old — waiting for a fresher one`);
        }
        await new Promise(r => setTimeout(r, OTP_POLL_INTERVAL_MS));
    }
    return null;
}

// Return { value, receivedAtMs, internetMessageId } for the newest Alliant
// verification email received after sinceMs, or null.
function readLatestAlliantOtp(sinceMs) {
    let raw;
    try {
        raw = require('fs').readFileSync(INBOX_JSON_PATH, 'utf8');
    } catch (e) {
        debug(`readLatestAlliantOtp: cannot read inbox: ${e.message}`);
        return null;
    }

    const emails = safeParseInboxJson(raw);
    let best = null;
    for (const e of emails) {
        const info = extractAlliantOtp(e);
        if (!info) continue;
        if (!Number.isFinite(info.receivedAtMs)) continue;
        if (info.receivedAtMs < sinceMs - 30_000) continue;   // ignore stale
        if (!best || info.receivedAtMs > best.receivedAtMs) best = info;
    }
    return best;
}

// Inbox JSON can occasionally be mid-write when we read it (the poller
// rewrites it in place). Peel off the first balanced JSON array we can find.
function safeParseInboxJson(raw) {
    if (!raw || typeof raw !== 'string') return [];
    try {
        return JSON.parse(raw);
    } catch (_) { /* fall through */ }

    // Scan for the first balanced top-level array.
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
        } else {
            if (ch === '"') inStr = true;
            else if (ch === '[') depth++;
            else if (ch === ']') {
                depth--;
                if (depth === 0) { end = i; break; }
            }
        }
    }
    if (end > 0) {
        try { return JSON.parse(raw.slice(0, end + 1)); } catch (_) { /* noop */ }
    }
    return [];
}

// Extract an Alliant OTP from a single email object. Returns
// { value, receivedAtMs, internetMessageId } or null.
function extractAlliantOtp(email) {
    const from = email.from || '';
    const subject = email.subject || '';
    const body = email.bodyText || email.bodyPreview || '';

    // Guard tightly on sender/subject so we don't accidentally match other
    // utilities' verification emails.
    if (!/alliantenergy\.com/i.test(from) && !/Alliant Energy/i.test(from)) return null;
    if (!/Alliant Energy.*Verification/i.test(subject) &&
        !/Verification.*Request/i.test(subject)) return null;

    const m = body.match(/Please use this code to complete your login:\s*(\d{6})/);
    if (!m) return null;

    // Prefer the strongest timestamp available.
    const tsRaw = email.receivedDateTime || email.sentDateTime || email.date || email.receivedAt;
    const receivedAtMs = tsRaw ? Date.parse(tsRaw) : NaN;

    return {
        value: m[1],
        receivedAtMs,
        internetMessageId: email.internetMessageId || email.id || null,
    };
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account numbers across ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        const loginAcctNums = [...new Set(loginAccount.acct_nums || [])];

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} (${loginAcctNums.length} acct#s) =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await logInWithOptional2FA(browserHelper.page, loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper.page, loginAccount, loginAcctNums);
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
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, String(acctNum), online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Navigate to an account's billing history and save the latest bill ───────
async function downloadForAccount(page, acctNum, username) {
    // ── 1. Make sure we're on the dashboard (stable anchor with the selector).
    debug(`[${username}][${acctNum}] Navigating to dashboard…`);
    await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('#accountSelect', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // ── 2. Open the account dropdown and pick the target. ────────────────────
    await page.evaluate(() => {
        const btn = document.querySelector('#accountSelect');
        if (btn) btn.click();
    });

    await page.waitForFunction(
        (target) => !!document.querySelector(`li[role="menuitem"][value="${target}"] a`),
        { timeout: 15000, polling: 250 },
        acctNum,
    );

    const selectedAddress = await page.evaluate((target) => {
        const lis = Array.from(document.querySelectorAll(`li[role="menuitem"][value="${target}"]`));
        if (!lis.length) return null;
        const first = lis[0];
        const a = first.querySelector('a');
        const addrText = first.textContent.trim();
        if (a) a.click();
        return addrText;
    }, acctNum);

    if (!selectedAddress) {
        throw new Error(`Account ${acctNum} not present in dropdown for this login`);
    }
    debug(`[${username}][${acctNum}] Selected: ${selectedAddress}`);

    // Let the app register the switch.
    await randomSleepDuration(debug, 1, 2);

    // ── 3. Go to Bill and Payment History. ───────────────────────────────────
    debug(`[${username}][${acctNum}] Navigating to billing history…`);
    await page.goto(BILLING_HIST_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('table tbody tr a.hyperlink', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Sanity-check the dropdown still shows this account (sometimes the first
    // pageload defaults to a different address — re-selecting makes the
    // history table match the intended account).
    const onCorrectAccount = await page.evaluate((target) => {
        const current = document.querySelector('#accountSelect .maindrop:last-of-type, #accountSelect .filter-option-inner')?.textContent || '';
        return current.includes(target);
    }, acctNum);

    if (!onCorrectAccount) {
        debug(`[${username}][${acctNum}] Dropdown mismatch — re-selecting account`);
        await page.evaluate((target) => {
            const btn = document.querySelector('#accountSelect');
            if (btn) btn.click();
            const li = document.querySelector(`li[role="menuitem"][value="${target}"]`);
            const a = li && li.querySelector('a');
            if (a) a.click();
        }, acctNum);
        await randomSleepDuration(debug, 2, 3);
        await page.waitForSelector('table tbody tr a.hyperlink', { timeout: 30000 });
    }

    // ── 4. Read the first row's bill date. ───────────────────────────────────
    const firstRowText = await page.evaluate(() => {
        const row = document.querySelector('table tbody tr');
        if (!row) return null;
        const cells = row.querySelectorAll('td');
        return cells[0] ? cells[0].textContent.trim() : null;
    });

    const billingDate = parseBillDate(firstRowText);
    if (!billingDate) {
        throw new Error(`Could not parse bill date from first row: "${firstRowText}"`);
    }
    debug(`[${username}][${acctNum}] Latest bill date: ${firstRowText} → ${billingDate}`);

    // ── 5. Intercept window.open and click the first "View" link. ───────────
    await page.evaluate(() => {
        window.__epPopupUrl = null;
        const origOpen = window.open;
        window.open = function (url) {
            window.__epPopupUrl = url;
            return null;   // don't actually open a tab
        };
        window.__epRestoreOpen = () => { window.open = origOpen; };
        const link = document.querySelector('table tbody tr a.hyperlink');
        if (link) link.click();
    });

    // Give the app a moment to invoke window.open from its click handler.
    const pdfUrl = await page.waitForFunction(
        () => window.__epPopupUrl || false,
        { timeout: 15000, polling: 300 },
    ).then(h => h.jsonValue());

    await page.evaluate(() => { try { window.__epRestoreOpen && window.__epRestoreOpen(); } catch (_) {} });

    if (!pdfUrl || typeof pdfUrl !== 'string' || !/BillPopLogin/i.test(pdfUrl)) {
        throw new Error(`Unexpected PDF popup URL: ${pdfUrl}`);
    }
    debug(`[${username}][${acctNum}] PDF URL captured (len=${pdfUrl.length}, host=${safeHost(pdfUrl)})`);

    // ── 6. Fetch the PDF with Node's https module. ───────────────────────────
    // CORS blocks in-page fetch to secure8.i-doxs.net, so we do it server-side.
    // The PDF URL contains a signed `id` HMAC, so session cookies are not
    // strictly required; we still forward them in case the server tightens up.
    let cookieHeader = '';
    try {
        const cookies = await page.cookies(pdfUrl);
        cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    } catch (_) { /* best effort */ }

    const buffer = await httpsGet(pdfUrl, {
        'User-Agent': customPuppeteerLaunchOptions.__customUserAgent,
        'Referer': 'https://myaccount.alliantenergy.com/',
        'Accept': 'application/pdf,*/*;q=0.8',
        ...(cookieHeader ? { 'Cookie': cookieHeader } : {}),
    });

    if (!buffer || buffer.length < 1000) {
        throw new Error(`PDF buffer too small (${buffer ? buffer.length : 0} bytes)`);
    }
    // Quick magic-byte check: "%PDF"
    if (buffer.slice(0, 4).toString('utf8') !== '%PDF') {
        throw new Error(`Downloaded content is not a PDF (first bytes: ${buffer.slice(0, 8).toString('hex')})`);
    }

    // ── 7. Save. ─────────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

// ─── Small utilities ────────────────────────────────────────────────────────

// Alliant billing history shows bill dates as MM/DD/YY. Convert to YYYYMMDD,
// assuming any two-digit year is within the 2000s.
function parseBillDate(text) {
    if (!text) return null;
    const m = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (!m) return null;
    const mm = m[1].padStart(2, '0');
    const dd = m[2].padStart(2, '0');
    let yyyy = m[3];
    if (yyyy.length === 2) yyyy = '20' + yyyy;
    return `${yyyy}${mm}${dd}`;
}

function safeHost(url) {
    try { return new URL(url).host; } catch (_) { return 'unknown-host'; }
}

// Small GET helper that follows up to 5 redirects and returns the final body
// as a Buffer. Uses Node's built-in `https` module so we're not dependent on
// the page's CORS context.
function httpsGet(url, headers = {}, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.get({
            protocol: u.protocol,
            host: u.host,
            path: u.pathname + u.search,
            headers,
        }, (res) => {
            const status = res.statusCode || 0;

            // Follow redirects manually (secure8.i-doxs.net does not currently
            // redirect, but be defensive).
            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) return reject(new Error(`Too many redirects: ${url}`));
                const next = new URL(res.headers.location, url).toString();
                return resolve(httpsGet(next, headers, redirectsLeft - 1));
            }

            if (status !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${status} fetching ${u.host}${u.pathname}`));
            }

            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(60000, () => {
            req.destroy(new Error(`Request timed out: ${u.host}${u.pathname}`));
        });
    });
}

main();
