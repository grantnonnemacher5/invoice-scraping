require("dotenv").config();
const debug = require('debug')('ep-scraper:coautilities');
const path = require('path');
const fs = require('fs').promises;
const db = require("../../data/dw-config");
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── City of Austin Utilities utility company id ─────────────────────────────
// TODO: confirm against utility_companies table. Per project rules, "scraper
// IDs aren't well maintained and not super important" — leaving as a
// placeholder. The DB query below uses this to scope unique logins.
const UTILITY_COMPANY_ID = 253;

// ─── Verified via Chrome inspection on 2026-05-19 ───────────────────────────
//
// Site: City of Austin Utilities customer portal (Opower DSS at
// dss-coa.opower.com), behind IBM ISAM SSO at coautilities.com.
//
// Login flow (no 2FA observed for this login):
//   1. Goto https://dss-coa.opower.com/
//   2. SP redirects to https://coautilities.com/isam/sps/auth (login page,
//      title "COA Login").
//   3. Fill #username and #password.
//   4. Submit #LoginForm (button[type=submit], "Log in"). ISAM posts to
//      /pkmslogin.form and bounces back to dss-coa.opower.com/dss/overview.
//   5. Success: button.account-dropdown-button is rendered in the global
//      header on every authenticated page.
//
// Per-account flow (one login, N accounts):
//   The Opower portal exposes accounts through a custom element,
//   <opower-widget-connected-accounts-selector>, that renders
//   button.account-dropdown-button in the header and an <li role="option">
//   list per account when expanded. Each option's textContent is the
//   10-digit account number IMMEDIATELY followed by the service address
//   with no separator (e.g. "20490000002901 S CAPITAL OF TEXAS HWY NB
//   UNIT 8, AUSTIN, TX, 78746" — note the "2901" is the street number,
//   not part of the account). Account number = first 10 consecutive
//   digits of the option text; we extract via /(\d{10})/. We open the
//   dropdown, find the option whose digits match the account number we
//   want, and click it — the widget triggers an in-place account switch
//   (no full navigation) and replaces the global header text once new
//   data has loaded.
//
// Bill history:
//   * /dss/billing/history renders one big table.history__table.
//   * Each row tr.activity is either a bill or a payment. Bill rows have
//     id="C-{billId}" and carry a "Download bill (PDF)" button inside
//     div.download-bill-button-container. Payment rows have id="P-{paymentId}"
//     and no download button.
//   * The first child cell (td.activity-date) holds the date in
//     "MMM DD, YYYY" form. Rows are newest-first; we read them in order.
//   * The widget paginates: bottom-right of the table has
//     button.pagination-button.next.control / .back.control buttons, and
//     the body text reports "Page N of M". Each page typically shows 4
//     bill rows. Disabled state is signalled by HTML disabled attr OR by
//     the class pagination-button--disabled. HISTORY MODE walks every
//     page; ongoing mode just reads page 1.
//
// Bill PDF download:
//   * Clicking the "Download bill (PDF)" button fires an in-page
//     fetch('/webcenter/edge/apis/bill-download-v1/cws/coa/bills/{billId}',
//     {credentials:'include'}) and saves the resulting Blob via a
//     transient URL.createObjectURL.
//   * The endpoint returns Content-Type application/pdf directly when
//     called with the session cookies present after login — no token
//     exchange, no popup, no Chrome PDF-viewer handoff.
//   * We replicate the button's network call from inside page.evaluate
//     (matches the Ameren pattern) and write the bytes to disk. We also
//     verify the corresponding download button is present in the DOM for
//     each bill before fetching, so we never download something the
//     user can't access via the UI.

const LOGIN_URL    = "https://dss-coa.opower.com/";
const HISTORY_URL  = "https://dss-coa.opower.com/dss/billing/history";
const OVERVIEW_URL = "https://dss-coa.opower.com/dss/overview";
const BILL_DL_BASE = "https://dss-coa.opower.com/webcenter/edge/apis/bill-download-v1/cws/coa/bills/";

const SELECTORS = {
    username:           '#username',
    password:           '#password',
    loginBtn:           '#LoginForm button[type="submit"]',
    // Login-success sentinel. We *can't* use button.account-dropdown-button
    // here — that button is rendered with width=0/height=0 (the
    // <opower-widget-connected-accounts-selector> custom element collapses
    // the trigger before its first interaction), so puppeteer's
    // waitForSelector(..., {visible: true}) times out even though the
    // element is in the DOM. The Overview link in the global nav is a real
    // 91x42 visible <a> on every authenticated Opower DSS page.
    loginSuccess:       'a[href*="/dss/overview"]',
    badCredentials:     '.error-message, #error_message, .alert-danger',
    accountDropdownBtn: 'button.account-dropdown-button',
    accountDropdownItem:'opower-widget-connected-accounts-selector li[role="option"]',
    // Single-account-login marker: when a login has only one account,
    // the connected-accounts widget renders this spacer DIV instead of
    // the dropdown trigger button. Used to short-circuit selectAccount().
    singleAcctSpacer:   'opower-widget-connected-accounts-selector .single-account-spacer',
    // Account number is displayed on /dss/overview inside .account-title
    // as "Your account\n#NNNNNNNNNN" — the only DOM-accessible place
    // we have it in single-account mode.
    overviewAcctTitle:  '.account-title',
    historyTable:       'table.history__table',
    activityRow:        'table.history__table tbody tr.activity',
    downloadBtn:        '.download-bill-button-container button',
    pagNextBtn:         'button.pagination-button.next.control',
    pagPrevBtn:         'button.pagination-button.back.control',
};

// ─── Optional HISTORY MODE ───────────────────────────────────────────────────
// CLI args are treated as account numbers. With any args present:
//   * Accounts named on the CLI download ALL available bills; other accounts
//     under the same login still run the latest-only flow.
// No args ⇒ original behavior (most-recent bill per account).
//
// Account numbers may be passed with or without leading zeros, with or
// without internal spaces/dashes (the CoA portal displays the 10-digit
// account number with no separator, but it's easy to mistype). Matches are
// done on a normalized form (non-digits stripped, leading zeros stripped).
const HISTORY_ACCT_NUMS_RAW = process.argv.slice(2)
    .map(a => a.trim())
    .filter(a => /\d{4,}/.test(a));
const normalizeAcct = (s) => String(s == null ? '' : s).replace(/\D/g, '').replace(/^0+/, '');
const HISTORY_ACCT_SET = new Set(HISTORY_ACCT_NUMS_RAW.map(normalizeAcct));
const HISTORY_MODE = HISTORY_ACCT_NUMS_RAW.length > 0;
if (HISTORY_MODE) {
    debug(`HISTORY MODE enabled for account numbers: ${HISTORY_ACCT_NUMS_RAW.join(', ')}`);
}

// Opower DSS paginates bills (Next/Prev buttons in the bottom-right of
// the history table, ~4 bills per page). Per the underlying API the
// retention window for this tenant goes back to 2010. Cap the
// history-mode collection to a reasonable number so a single rogue
// account can't dump unbounded data. Adjust upward if you actually need
// > 36 bills for a given account.
const HISTORY_MAX_BILLS = 36;

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
    // Force browserHelper to click the login button via page.evaluate per
    // project convention.
    __clickUsingEvaluate: true,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: SELECTORS.username,
    passwordSelector: SELECTORS.password,
    loginButtonSelector: SELECTORS.loginBtn,
    loginSuccessSelector: SELECTORS.loginSuccess,
    badCredentialsSelector: SELECTORS.badCredentials,
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // We deliberately do NOT use getAccounts() here. getAccounts() applies
    // billing_status / latest_invoice_date filtering that's appropriate for a
    // "what needs bills this run" view, but causes whole logins to vanish
    // once their accounts have been collected. For an ongoing scraper we
    // want to attempt every active login under this utility every run and
    // then attempt every account the login exposes — the dropdown is the
    // source of truth for which accounts exist, not the DB.
    const uniqueLogins = await fetchLoginsForUtility(UTILITY_COMPANY_ID);
    debug(`Fetched ${uniqueLogins.length} login(s) for utility_company_id=${UTILITY_COMPANY_ID}`);

    for (const loginAccount of uniqueLogins) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 1,
            });

            await loginAndLog(
                browserHelper.page,
                loginAccount.online_access_username,
                loginAccount.online_access_password,
            );

            await scrapeLogin(browserHelper.page, loginAccount);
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

// ─── DB: unique active logins for this utility ──────────────────────────────
// Bypasses getAccounts() so per-account status / latest_invoice_date filters
// don't drop logins from the run. We only care that the login itself is
// associated with at least one active, online-delivery account under this
// utility — that's enough to justify attempting the login. The Opower
// dropdown will tell us which accounts actually exist post-login.
async function fetchLoginsForUtility(utilityCompanyId) {
    const rows = await db("utility_accounts")
        .where({ utility_company_id: utilityCompanyId, status: "Active" })
        .where("delivery_method", "LIKE", "%online%")
        .whereNotNull("online_access_username")
        .whereNotNull("online_access_password")
        .select("online_access_username", "online_access_password");
    const seen = new Set();
    const logins = [];
    for (const r of rows) {
        const key = `${r.online_access_username}||${r.online_access_password}`;
        if (seen.has(key)) continue;
        seen.add(key);
        logins.push(r);
    }
    return logins;
}

// ─── Diagnostic snapshot of the current page state ───────────────────────────
// Used by loginAndLog() and the dropdown helpers to make it obvious from logs
// where the puppeteer browser actually landed and what's available in the DOM.
async function safePageState(page, label) {
    try {
        const state = await page.evaluate(() => {
            const findEl = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return { present: false };
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                return {
                    present: true,
                    width: Math.round(r.width),
                    height: Math.round(r.height),
                    display: cs.display,
                    visibility: cs.visibility,
                    text: (el.textContent || '').trim().slice(0, 60),
                };
            };
            const txt = (document.body && document.body.innerText) || '';
            // Common error containers — surface their text so bad-credential
            // flows aren't invisible.
            const errors = Array.from(document.querySelectorAll(
                '.error-message, #error_message, .alert-danger, .login-error, [role="alert"]'
            )).map(el => (el.textContent || '').trim().slice(0, 160)).filter(Boolean);
            return {
                url: location.origin + location.pathname,
                href: location.href,
                title: document.title,
                bodyTextLen: txt.length,
                bodyTextHead: txt.replace(/\s+/g, ' ').slice(0, 200),
                visibleErrorMessages: errors,
                opowerOverviewLink: findEl('a[href*="/dss/overview"]'),
                opowerDropdownBtn: findEl('button.account-dropdown-button'),
                logoutButton: findEl('button.logout-button'),
                navigation: findEl('.navigation, nav'),
                pageContent: findEl('.page-content, main'),
                loginUsernameField: findEl('#username'),
            };
        });
        debug(`[${label}] STATE: ${JSON.stringify(state)}`);
        return state;
    } catch (e) {
        debug(`[${label}] STATE: capture failed: ${e.message}`);
        return null;
    }
}

// ─── Login flow with verbose diagnostics ────────────────────────────────────
// Replaces browserHelper.logIn() for this site. The portal sits behind IBM
// ISAM SSO and the post-login redirect can land users on the COA WCM main
// portal (coautilities.com/wps/...) or the Opower DSS app
// (dss-coa.opower.com/dss/overview). browserHelper.logIn() can only wait for
// ONE selector with visible:true; that's brittle because:
//   * The Opower dropdown button is rendered with a 0x0 bounding box (the
//     custom element collapses the trigger pre-interaction), so visible:true
//     refuses to consider it visible.
//   * If SSO lands the user on the COA main portal, none of the Opower
//     selectors exist at all.
// We instead:
//   1. Navigate to LOGIN_URL, log where we landed.
//   2. Fill credentials, click submit via evaluate, log the post-submit URL.
//   3. Surface any visible error text (bad-creds path is otherwise silent).
//   4. Force-navigate to /dss/overview if we didn't already land there.
//   5. Wait for either the Opower dropdown button or the Overview nav link to
//      exist in the DOM (presence-only, not visibility-strict), then dump the
//      final DOM state for the log.
async function loginAndLog(page, username, password) {
    debug(`[${username}] Navigating to login URL: ${LOGIN_URL}`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await safePageState(page, `${username} | after goto`);

    debug(`[${username}] Waiting for login form (${SELECTORS.username})`);
    await page.waitForSelector(SELECTORS.username, { timeout: 30000 });
    await page.waitForSelector(SELECTORS.password, { timeout: 30000 });

    // Clear then type — some browsers preserve form state across navigations.
    await page.evaluate((u, p) => {
        const ue = document.querySelector(u);
        const pe = document.querySelector(p);
        if (ue) ue.value = '';
        if (pe) pe.value = '';
    }, SELECTORS.username, SELECTORS.password);
    await page.type(SELECTORS.username, username, { delay: 30 });
    await page.type(SELECTORS.password, password, { delay: 30 });
    debug(`[${username}] Credentials entered`);

    debug(`[${username}] Submitting login form via evaluate-click on ${SELECTORS.loginBtn}`);
    const submitResult = await Promise.allSettled([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => {
            const b = document.querySelector(sel);
            if (!b) throw new Error('login button not found at submit');
            b.click();
        }, SELECTORS.loginBtn),
    ]);
    for (const r of submitResult) {
        if (r.status === 'rejected') {
            debug(`[${username}] Submit step warning: ${r.reason && r.reason.message}`);
        }
    }

    const afterSubmit = await safePageState(page, `${username} | after submit`);

    // Bad-creds detection: if we never left the ISAM login page, or if any
    // visible error message is present, fail loudly.
    const stillOnLogin = afterSubmit && afterSubmit.loginUsernameField && afterSubmit.loginUsernameField.present;
    const visibleErrors = (afterSubmit && afterSubmit.visibleErrorMessages) || [];
    if (stillOnLogin || visibleErrors.length) {
        throw new Error(
            `Login may have failed (stillOnLoginForm=${!!stillOnLogin}, errors=${JSON.stringify(visibleErrors)}, url=${afterSubmit && afterSubmit.url})`
        );
    }

    // SSO can leave us on coautilities.com/wps/... — push into the Opower
    // portal explicitly so the dropdown widget is reachable.
    const onOpower = (afterSubmit && afterSubmit.href || '').includes('dss-coa.opower.com');
    if (!onOpower) {
        debug(`[${username}] Not on Opower portal yet — navigating explicitly to ${HISTORY_URL.replace('/billing/history', '/overview')}`);
        await page.goto('https://dss-coa.opower.com/dss/overview', { waitUntil: 'networkidle2', timeout: 60000 });
        await safePageState(page, `${username} | after force-nav to /dss/overview`);
    }

    // Final readiness: presence (NOT visibility) of either the Overview nav
    // link or the dropdown button. The dropdown button has 0x0 bounds so
    // visible:true would deadlock us.
    debug(`[${username}] Waiting (DOM presence, not visibility) for Opower sentinel`);
    await page.waitForFunction(
        () => !!document.querySelector('a[href*="/dss/overview"]') ||
              !!document.querySelector('button.account-dropdown-button'),
        { timeout: 30000 }
    );

    await safePageState(page, `${username} | login complete`);
    debug(`[${username}] Logged in successfully`);
}

// ─── Process all accounts for one login ───────────────────────────────────────
// Uses the portal's account dropdown as the source of truth — every account
// the login can see is scraped, regardless of what billing_status or
// latest_invoice_date the DB has for it. HISTORY MODE simply controls which
// of those accounts download every retained bill vs just the latest one.
async function scrapeLogin(page, loginAccount) {
    const { online_access_username } = loginAccount;

    await safePageState(page, `${online_access_username} | scrapeLogin start`);

    // Navigate to /dss/billing/history BEFORE reading the dropdown. SSO
    // typically lands us on /dss/landing, where the connected-accounts
    // widget only shows the current account in its trigger and does NOT
    // populate the dropdown options list. On the billing-history page the
    // widget renders every account this login can see.
    debug(`[${online_access_username}] Navigating to ${HISTORY_URL} so dropdown populates`);
    await page.goto(HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.historyTable, { timeout: 30000 }).catch(() => null);
    await page.waitForSelector(SELECTORS.activityRow, { timeout: 15000 }).catch(() => null);
    await safePageState(page, `${online_access_username} | after goto history (pre-dropdown read)`);

    const dropdownAccts = await getDropdownAccounts(page);
    debug(`[${online_access_username}] Dropdown accounts (${dropdownAccts.length}): ${JSON.stringify(dropdownAccts)}`);

    if (!dropdownAccts.length) {
        debug(`[${online_access_username}] No accounts visible in dropdown — skipping`);
        return;
    }

    let firstIteration = true;
    for (const dropdownAcct of dropdownAccts) {
        const fileAcctNum = dropdownAcct;
        const isHistory = HISTORY_MODE && HISTORY_ACCT_SET.has(normalizeAcct(dropdownAcct));

        debug(`[${online_access_username}] Processing ${dropdownAcct}${isHistory ? ' (HISTORY — all invoices)' : ''}`);

        try {
            await selectAccount(page, dropdownAcct, online_access_username);

            // We pre-navigated to HISTORY_URL above to populate the
            // dropdown; for the FIRST iteration we're already on the
            // history page for the current account, so reloading would
            // just waste a round-trip. For subsequent iterations
            // selectAccount may have done an in-place data swap that
            // re-renders the table, but to be safe we still goto.
            if (!firstIteration || !page.url().includes('/dss/billing/history')) {
                await page.goto(HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
            }
            firstIteration = false;
            await page.waitForSelector(SELECTORS.historyTable, { timeout: 30000 });
            // The history table is populated client-side after the page's
            // initial paint. Wait until at least one row appears or until
            // the timeout — the next read tolerates an empty table.
            await page.waitForSelector(SELECTORS.activityRow, { timeout: 15000 }).catch(() => null);
            await randomSleepDuration(debug, 2, 3);

            // For ongoing runs we only need the most recent bill, which is
            // always on page 1 (rows render newest-first). For HISTORY MODE
            // we walk every page of the pager to collect the full set.
            let bills;
            if (isHistory) {
                bills = await collectAllBillRows(page, online_access_username, dropdownAcct);
            } else {
                bills = await readBillRows(page);
            }
            if (!bills.length) {
                debug(`[${online_access_username}][${dropdownAcct}] No bill rows found — skipping`);
                continue;
            }

            const toDownload = isHistory ? bills.slice(0, HISTORY_MAX_BILLS) : bills.slice(0, 1);
            debug(`[${online_access_username}][${dropdownAcct}] ${bills.length} bill(s) found across all pages, downloading ${toDownload.length}`);

            for (const bill of toDownload) {
                try {
                    await downloadOneBill(page, fileAcctNum, bill, online_access_username);
                } catch (err) {
                    debug(`[${online_access_username}][${fileAcctNum}] Bill ${bill.date} failed: ${err.message}`);
                }
                await randomSleepDuration(debug, 1, 3);
            }
        } catch (err) {
            debug(`[${online_access_username}][${dropdownAcct}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: dropdownAcct }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Discover available accounts on the dropdown ─────────────────────────────
// Two modes:
//   * Multi-account login: <opower-widget-connected-accounts-selector>
//     renders button.account-dropdown-button as the trigger and an
//     <li role="option"> list of accounts when opened.
//   * Single-account login: same widget renders div.single-account-spacer
//     in place of the dropdown button — the account number is NOT
//     displayed anywhere on /dss/billing/history. We fall back to
//     /dss/overview, where .account-title carries "Your account #NNNN".
async function getDropdownAccounts(page) {
    // Multi-account fast path: short wait for the dropdown trigger. 10s is
    // enough (the widget mounts in ~1-2s after the page load completes),
    // and limiting the wait keeps the single-account fallback responsive.
    const haveBtn = await page.waitForSelector(SELECTORS.accountDropdownBtn, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

    if (haveBtn) {
        // Open the dropdown.
        await page.evaluate((sel) => {
            const b = document.querySelector(sel);
            if (b) b.click();
        }, SELECTORS.accountDropdownBtn);

        const haveOptions = await page.waitForSelector(SELECTORS.accountDropdownItem, { timeout: 5000 })
            .then(() => true)
            .catch(() => false);

        let accts = [];
        if (haveOptions) {
            accts = await page.evaluate((sel) => {
                return Array.from(document.querySelectorAll(sel)).map(li => {
                    const text = (li.textContent || '').replace(/\s+/g, ' ').trim();
                    const m = text.match(/(\d{10})/);
                    return m ? m[1] : null;
                }).filter(Boolean);
            }, SELECTORS.accountDropdownItem);

            // Close the dropdown again so the next selectAccount call starts
            // from a known state.
            await page.evaluate((sel) => {
                const b = document.querySelector(sel);
                if (b) b.click();
            }, SELECTORS.accountDropdownBtn);
        } else {
            // Dropdown exists but no options enumerated: read the header
            // text as a fallback (some single-account logins render the
            // trigger button without an expandable menu).
            const headerAcct = await page.evaluate((sel) => {
                const b = document.querySelector(sel);
                const m = b && (b.textContent || '').match(/(\d{10})/);
                return m ? m[1] : null;
            }, SELECTORS.accountDropdownBtn);
            if (headerAcct) accts = [headerAcct];
        }
        return accts;
    }

    // Single-account mode: navigate to /dss/overview where the account
    // number is displayed inside .account-title. We snapshot the current
    // URL and return to it after so the caller can continue scraping
    // history without an extra round-trip.
    debug(`No account-dropdown-button after 10s — assuming single-account login; reading from ${OVERVIEW_URL}`);
    const beforeUrl = page.url();
    try {
        await page.goto(OVERVIEW_URL, { waitUntil: 'networkidle2', timeout: 60000 });
        await page.waitForSelector(SELECTORS.overviewAcctTitle, { timeout: 30000 }).catch(() => null);
        const singleAcct = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const m = (el.textContent || '').match(/(\d{10})/);
            return m ? m[1] : null;
        }, SELECTORS.overviewAcctTitle);
        if (!singleAcct) {
            debug(`Single-account fallback found no .account-title with a 10-digit number on ${OVERVIEW_URL}`);
            return [];
        }
        debug(`Single-account mode: detected account ${singleAcct}`);
        if (beforeUrl && !beforeUrl.includes('/dss/overview')) {
            await page.goto(beforeUrl, { waitUntil: 'networkidle2', timeout: 60000 });
            await page.waitForSelector(SELECTORS.historyTable, { timeout: 30000 }).catch(() => null);
            await page.waitForSelector(SELECTORS.activityRow, { timeout: 15000 }).catch(() => null);
        }
        return [singleAcct];
    } catch (e) {
        debug(`Single-account fallback failed: ${e.message}`);
        return [];
    }
}

// ─── Switch the active account via the connected-accounts widget ─────────────
// Mirrors a user opening the dropdown and clicking the desired account. The
// widget is a custom element; selection triggers an in-place data swap, not
// a full navigation, so we wait for the header text to refresh instead of
// page.waitForNavigation.
async function selectAccount(page, acctNum, username) {
    // Single-account login: no dropdown to click, only one account exists
    // and the bill-history page is already scoped to it.
    const hasDropdown = await page.evaluate((sel) => !!document.querySelector(sel), SELECTORS.accountDropdownBtn);
    if (!hasDropdown) {
        debug(`[${username}][${acctNum}] Single-account mode (no dropdown) — already on the only account`);
        return;
    }

    const headerAcct = await readHeaderAcct(page);
    if (normalizeAcct(headerAcct) === normalizeAcct(acctNum)) {
        debug(`[${username}][${acctNum}] Already selected`);
        return;
    }
    debug(`[${username}][${acctNum}] Switching account from ${headerAcct || '(none)'}...`);

    // Open the dropdown then click the matching option. The list can render
    // lazily after the button click, so we poll for the option inside the
    // same evaluate to keep the human-style click sequence atomic.
    const clicked = await page.evaluate(async (btnSel, itemSel, target) => {
        const b = document.querySelector(btnSel);
        if (!b) return false;
        b.click();
        for (let i = 0; i < 20; i++) {
            const items = Array.from(document.querySelectorAll(itemSel));
            const match = items.find(li => {
                const m = (li.textContent || '').match(/(\d{10})/);
                return m && m[1] === target;
            });
            if (match) { match.click(); return true; }
            await new Promise(r => setTimeout(r, 100));
        }
        return false;
    }, SELECTORS.accountDropdownBtn, SELECTORS.accountDropdownItem, acctNum);

    if (!clicked) {
        throw new Error(`Could not find dropdown option for account ${acctNum}`);
    }

    // The widget refreshes account-scoped state asynchronously; wait until
    // the header button shows the new account number.
    await page.waitForFunction((sel, want) => {
        const b = document.querySelector(sel);
        if (!b) return false;
        const m = (b.textContent || '').match(/(\d{10})/);
        return !!(m && m[1] === want);
    }, { timeout: 30000 }, SELECTORS.accountDropdownBtn, acctNum);

    await randomSleepDuration(debug, 2, 3);
}

async function readHeaderAcct(page) {
    return page.evaluate((sel) => {
        const b = document.querySelector(sel);
        if (!b) return null;
        const m = (b.textContent || '').match(/(\d{10})/);
        return m ? m[1] : null;
    }, SELECTORS.accountDropdownBtn);
}

// ─── Read the bill rows on the current history view ─────────────────────────
// Filters to rows with id="C-..." that expose a download button. Returns
// [{ billId, date, billingDate: 'YYYYMMDD' }, ...] in the order the page
// renders them (newest-first).
async function readBillRows(page) {
    return page.evaluate((rowSel) => {
        const MONTHS = {jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12'};
        return Array.from(document.querySelectorAll(rowSel))
            .filter(r => /^C-\d+/.test(r.id || '') && r.querySelector('.download-bill-button-container button'))
            .map(r => {
                const id = r.id.replace(/^C-/, '');
                const dateCell = r.children[0] ? (r.children[0].textContent || '').trim() : '';
                const m = dateCell.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4})$/);
                if (!m) return null;
                const mon = MONTHS[m[1].toLowerCase()];
                if (!mon) return null;
                const day = String(parseInt(m[2], 10)).padStart(2, '0');
                return { billId: id, date: dateCell, billingDate: `${m[3]}${mon}${day}` };
            })
            .filter(Boolean);
    }, SELECTORS.activityRow);
}

// ─── Pagination state for the bill-history pager ─────────────────────────────
// The pager renders two <button>s with .pagination-button (back/next). The
// rendered page-of-pages text lives in the widget body as "Page N of M".
// "Next disabled" is signalled by HTML `disabled` and/or
// CSS class `pagination-button--disabled`.
async function getPagerState(page) {
    return page.evaluate((nextSel, prevSel) => {
        const txt = (document.body && document.body.innerText) || '';
        const m = txt.match(/Page\s+(\d+)\s+of\s+(\d+)/i);
        const isDisabled = (el) => !el || el.disabled === true || /pagination-button--disabled/.test((el.className||'').toString());
        return {
            current:      m ? parseInt(m[1], 10) : null,
            total:        m ? parseInt(m[2], 10) : null,
            nextDisabled: isDisabled(document.querySelector(nextSel)),
            prevDisabled: isDisabled(document.querySelector(prevSel)),
        };
    }, SELECTORS.pagNextBtn, SELECTORS.pagPrevBtn);
}

// Advance one page. Returns true if the pager actually moved AND the new
// page's rows have fully rendered, false if Next was disabled or no row
// turnover happened in time. Race details: after the click the widget
// briefly toggles BOTH pagination buttons to disabled while the
// financialHistory API call is in flight. The "Page N of M" text often
// updates BEFORE the rows do. So we must require BOTH a new (non-empty)
// row set AND the page-number advance, then add a small settle before
// reading getPagerState() — otherwise we'd see nextDisabled=true from the
// loading state and bail out one page too early.
async function goToNextPage(page, username, acctNum) {
    const before = await getPagerState(page);
    debug(`[${username}][${acctNum}] pager BEFORE next: ${JSON.stringify(before)}`);
    if (before.nextDisabled) return false;
    if (before.current && before.total && before.current >= before.total) return false;

    // Snapshot row ids so we can detect when the widget re-renders.
    const beforeIds = await page.evaluate((sel) => {
        return Array.from(document.querySelectorAll(sel))
            .filter(r => /^C-/.test(r.id || ''))
            .map(r => r.id);
    }, SELECTORS.activityRow);

    // Click Next via evaluate (project rule: clicks go through page.evaluate).
    await page.evaluate((sel) => {
        const b = document.querySelector(sel);
        if (b && !b.disabled) b.click();
    }, SELECTORS.pagNextBtn);

    // Wait for the new page to FULLY render: non-empty rows whose ids
    // differ from the snapshot AND page-number indicator advanced. Without
    // the row check we'd return as soon as the "Page N of M" text updated,
    // which can happen before the rows are repainted.
    const advanced = await page.waitForFunction((sel, oldIds, prevPage) => {
        const ids = Array.from(document.querySelectorAll(sel))
            .filter(r => /^C-/.test(r.id || ''))
            .map(r => r.id);
        if (!ids.length) return false;
        if (JSON.stringify(ids) === oldIds) return false;
        const t = (document.body && document.body.innerText) || '';
        const m = t.match(/Page\s+(\d+)\s+of\s+(\d+)/i);
        if (!m) return false;
        return parseInt(m[1], 10) > prevPage;
    }, { timeout: 20000 }, SELECTORS.activityRow, JSON.stringify(beforeIds), before.current || 0)
        .then(() => true)
        .catch(() => false);

    if (!advanced) {
        const after = await getPagerState(page);
        debug(`[${username}][${acctNum}] pager AFTER  next: ${JSON.stringify(after)} (advanced=false)`);
        return false;
    }

    // The disabled flags on Next/Prev are momentarily set to true while the
    // page is loading. After rows arrive, the widget flips them back to
    // their real state. Give it a beat before we read getPagerState() so
    // the next iteration sees nextDisabled correctly. 1.5s is comfortably
    // longer than the worst observed render time and gives the row DOM
    // time to fully settle before readBillRows() in the caller.
    await new Promise(r => setTimeout(r, 1500));

    const after = await getPagerState(page);
    debug(`[${username}][${acctNum}] pager AFTER  next: ${JSON.stringify(after)} (advanced=true)`);

    if (before.current && after.current && after.current <= before.current) return false;
    return true;
}

// Walk the pager from the current view, deduplicating bills by billId.
// Caller is expected to have already navigated to HISTORY_URL for the
// account in scope, so we start on page 1.
async function collectAllBillRows(page, username, acctNum) {
    const all = [];
    const seen = new Set();
    const pushUnique = (rows) => {
        for (const r of rows) {
            if (seen.has(r.billId)) continue;
            seen.add(r.billId);
            all.push(r);
        }
    };

    const initialState = await getPagerState(page);
    const totalPages = initialState.total || 1;
    debug(`[${username}][${acctNum}] history pager: ${totalPages} total page(s) reported`);

    // Page 1 (we're already here)
    pushUnique(await readBillRows(page));
    debug(`[${username}][${acctNum}] page 1: ${all.length} bill(s) collected`);

    let pageNum = 1;
    while (true) {
        if (all.length >= HISTORY_MAX_BILLS) {
            debug(`[${username}][${acctNum}] reached HISTORY_MAX_BILLS=${HISTORY_MAX_BILLS}, stopping pagination`);
            break;
        }
        const advanced = await goToNextPage(page, username, acctNum);
        if (!advanced) break;
        pageNum += 1;
        const rows = await readBillRows(page);
        pushUnique(rows);
        debug(`[${username}][${acctNum}] page ${pageNum}: +${rows.length} row(s), ${all.length} total bill(s) collected`);
        if (pageNum > 50) {
            // Safety: every observed account has < 10 pages; bail out if
            // somehow the pager loops.
            debug(`[${username}][${acctNum}] bailout after 50 pages (likely a pager bug)`);
            break;
        }
        await randomSleepDuration(debug, 1, 2);
    }

    return all;
}

// ─── Download a single bill PDF ──────────────────────────────────────────────
// The portal's "Download bill (PDF)" button performs an in-page
// fetch('/webcenter/edge/apis/bill-download-v1/cws/coa/bills/{billId}',
// {credentials:'include'}) and saves the Blob locally. We replicate that
// network call from page.evaluate — the response body is the PDF directly.
// We also confirm the bill's download button is present in the current DOM
// before fetching, so we never request a PDF the UI doesn't expose.
async function downloadOneBill(page, acctNum, bill, username) {
    const targetFileName = `${vendor}_${acctNum}_${bill.billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // Idempotent re-runs: skip if already saved.
    try {
        const stat = await fs.stat(targetFilePath);
        if (stat.size > 1000) {
            debug(`[${username}][${acctNum}] ${bill.date}: already saved (${stat.size} bytes), skipping`);
            return;
        }
    } catch (_) { /* not present yet */ }

    // Note: we deliberately do NOT check that the bill's row is still in
    // the DOM here. The /bill-download-v1/.../bills/{id} endpoint works
    // with just the session cookie, so a bill we collected on (say) page 3
    // of the pager is still downloadable after the pager has moved on to
    // page 10. We already validated the billId itself by reading it off
    // its tr.activity row during collectAllBillRows().
    const url = BILL_DL_BASE + bill.billId;
    debug(`[${username}][${acctNum}] ${bill.date}: fetching ${url}`);

    let buffer;
    try {
        const base64 = await page.evaluate(async (u) => {
            const res = await fetch(u, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunk = 8192;
            for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            return btoa(binary);
        }, url);
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        throw new Error(`PDF fetch failed: ${e.message}`);
    }

    if (!buffer || buffer.length < 1000) {
        throw new Error(`PDF buffer too small (${buffer ? buffer.length : 0} bytes)`);
    }
    if (buffer.slice(0, 4).toString('utf8') !== '%PDF') {
        throw new Error(`Downloaded content is not a PDF (first bytes: ${buffer.slice(0, 8).toString('hex')})`);
    }

    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] ${bill.date}: saved ${targetFileName} (${buffer.length} bytes)`);
}

main();
