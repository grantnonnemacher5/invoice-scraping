require("dotenv").config();
const debug = require('debug')('ep-scraper:metropolitanstlouissewerdistrict');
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

// ─── Metropolitan St. Louis Sewer District utility company id ───────────────
// Per the CSV all MSD rows share utility_company_id = 433.
const UTILITY_COMPANY_ID = 433;

// ─── Verified via Chrome inspection on 2026-05-15 ───────────────────────────
//
// Site: ASP.NET WebForms at https://myaccount.stlmsd.com/MSDSSP/…
//
// Standard login flow (no 2FA):
//   1. Goto https://myaccount.stlmsd.com/MSDSSP/Index.aspx
//   2. Fill #body_content_txtUsername and #body_content_txtPassword
//   3. Click #body_content_btnLogin (input[type=submit], value="Login")
//      The button triggers WebForm_DoPostBackWithOptions with validation
//      group "LoginValidation". A plain JS .click() is enough.
//   4. Success: redirects to /MSDSSP/AccountSummary.aspx.
//
// Per-account flow (all accounts share one login):
//   1. From AccountSummary or BillHistory pages, the account dropdown
//      <select id="AccountSummaryHeaderControl1_headerAccountSelector"> has
//      one <option> per account. Options use the "stripped" form (e.g.
//      "477568-0"); the portal's internal record keeps the leading zero
//      ("0477568-0") and that is the form Kubra/i-doxs sees. We match against
//      CLI / DB account numbers using a normalized form (strip dashes &
//      leading zeros).
//   2. Changing the dropdown fires `__doPostBack` on the same selector and
//      reloads the page with the new account in scope. We wait for the
//      header service-address text to refresh before continuing.
//   3. Goto /MSDSSP/BillHistory.aspx
//   4. Each historical bill row has a <a href="KubraStatement.aspx?YYYYMMDD"
//      target="_blank"> on the date cell. Clicking it pops a new tab.
//
// Bill PDF flow (Kubra / i-doxs):
//   1. The popup loads myaccount.stlmsd.com/MSDSSP/KubraStatement.aspx?DATE.
//      That ASP.NET handler builds a signed redirect to
//      https://secure8.i-doxs.net/MSD/BillPopLogin.aspx?account=…&id=HMAC.
//   2. BillPopLogin.aspx authenticates the HMAC and redirects to
//      https://secure8.i-doxs.net/MSD/Secure/BillPop.aspx, setting an
//      i-doxs session cookie along the way.
//   3. BillPop.aspx loads the PDF via a child element pointing at
//      https://secure8.i-doxs.net/MSD/Secure/__ImageGrabber.axd
//          ?id={SESSION_TOKEN}&act=MSD&catid=1&dbid=…&dockey=…
//          &page=1&format=PDFINLINE&zoom=100&docpages=1
//   4. Same-tab navigation to KubraStatement.aspx is rejected (it redirects
//      back to BillHistory.aspx). The popup target is required. Once the
//      popup is on BillPop.aspx, an in-page `fetch` to __ImageGrabber.axd
//      succeeds because cookies are same-origin.
//
// Pagination on BillHistory.aspx:
//   * Bills are shown 10 per page across N pages (currently 4 for the bigger
//     accounts). Next/Last/Go are <a> postbacks:
//       __doPostBack('ctl00$body_content$BillingDataGridViewer$DataGridViewer$DataGridViewer_BtnNext','')
//       __doPostBack('ctl00$body_content$BillingDataGridViewer$DataGridViewer$DataGridViewer_BtnLast','')
//   * We walk pages with `Next` until the rendered date set stops changing,
//     which terminates cleanly even if the postback no-ops on the last page.
//
// Per-account filename: MetropolitanStLouisSewerDistrict_{acctNum}_{YYYYMMDD}.pdf
// (acctNum preserves the dashed form as shown in the portal, e.g. 0477568-0.)

const LOGIN_URL          = "https://myaccount.stlmsd.com/MSDSSP/Index.aspx";
const SUMMARY_URL        = "https://myaccount.stlmsd.com/MSDSSP/AccountSummary.aspx";
const BILL_HISTORY_URL   = "https://myaccount.stlmsd.com/MSDSSP/BillHistory.aspx";

// Selectors that map to the WebForms server-side IDs.
const SELECTORS = {
    username:          '#body_content_txtUsername',
    password:          '#body_content_txtPassword',
    loginBtn:          '#body_content_btnLogin',
    loginSuccess:      '#AccountSummaryHeaderControl1_headerAccountSelector', // appears on all post-login pages
    badCredentials:    '.LoginErrorText, .alert-danger',
    accountDropdown:   '#AccountSummaryHeaderControl1_headerAccountSelector',
    serviceAddress:    '#AccountSummaryHeaderControl1_headerAccountInfoServiceAddress1Data',
    billRowDateLink:   'a[href*="KubraStatement.aspx"]',
    pageOfTotal:       'span', // free-form scan for "Page N of M"
    nextPageLink:      'a[href*="DataGridViewer_BtnNext"]',
};

// ─── Optional HISTORY MODE ───────────────────────────────────────────────────
// CLI args (after `node script.js`) are treated as account numbers. When any
// are provided, the scraper runs in HISTORY MODE:
//   * Every CLI-provided account is pushed onto every login's
//     uniqueAccount.acct_nums so we're always looking for it (regardless of
//     the DB's view of which login owns which accounts).
//   * When processing an account that appears in the CLI args, the scraper
//     downloads ALL available invoices across all pages of bill history.
//     Accounts NOT in the args still follow the normal latest-only flow.
// With no args the scraper behaves exactly as before.
//
// Account numbers may be passed with or without dashes; matches are done on
// a normalized form (dashes stripped, leading zeros stripped) so 0477568-0,
// 477568-0, and 04775680 all match the same dropdown option.
const HISTORY_ACCT_NUMS_RAW = process.argv.slice(2).filter(a => /^[A-Za-z0-9][\w-]*$/.test(a));
const normalizeAcct = (s) => String(s).replace(/-/g, '').replace(/^0+/, '');
const HISTORY_ACCT_SET = new Set(HISTORY_ACCT_NUMS_RAW.map(normalizeAcct));
const HISTORY_MODE = HISTORY_ACCT_NUMS_RAW.length > 0;
if (HISTORY_MODE) {
    debug(`HISTORY MODE enabled for account numbers: ${HISTORY_ACCT_NUMS_RAW.join(', ')}`);
}

// MSD's portal advertises ~35 historical bills per account, but Kubra/i-doxs
// only actually retains PDF files for the most recent 24. Attempts on older
// bills time out in the popup. Cap the history fetch accordingly. Bills are
// listed newest-first, so this just truncates the tail.
const HISTORY_MAX_BILLS = 24;

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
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

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID, HISTORY_MODE ? "all" : {});

    // HISTORY MODE: push CLI-provided accounts onto every uniqueAccount so we
    // attempt them even if the DB doesn't currently associate them with a
    // login. Mirrors Ameren's HISTORY_MODE flow.
    if (HISTORY_MODE) {
        for (const acct of uniqueAccounts) {
            acct.acct_nums = acct.acct_nums || [];
            for (const histAcct of HISTORY_ACCT_NUMS_RAW) {
                if (!acct.acct_nums.includes(histAcct)) acct.acct_nums.push(histAcct);
            }
        }
        for (const histAcct of HISTORY_ACCT_NUMS_RAW) {
            if (!acctNums.includes(histAcct)) acctNums.push(histAcct);
        }
    }

    debug(`${acctNums.length} total account numbers across ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        const loginAcctNums = [...new Set(loginAccount.acct_nums || acctNums)];

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} (${loginAcctNums.length} acct#s) =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 1,
            });

            await browserHelper.logIn(loginDetails);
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

    // Discover the actual dropdown option values (the portal's canonical form
    // for each account). We match CLI/DB account numbers to these by their
    // normalized form. Some MSD accounts include a leading zero internally
    // that the dropdown trims for display.
    const dropdownOpts = await getDropdownAccountOptions(page);
    debug(`[${online_access_username}] Dropdown accounts: ${JSON.stringify(dropdownOpts)}`);

    for (const acctNum of acctNums) {
        // Resolve to the dropdown's canonical form so we click the right option
        // even when the CLI/DB form differs in leading zeros.
        const dropdownValue = resolveDropdownValue(acctNum, dropdownOpts);
        const fileAcctNum = dropdownValue || String(acctNum); // prefer the portal-canonical form
        const isHistory = HISTORY_MODE && HISTORY_ACCT_SET.has(normalizeAcct(acctNum));

        debug(`[${online_access_username}] Processing ${acctNum} (dropdown=${dropdownValue || '(none)'})${isHistory ? ' (HISTORY — all invoices)' : ''}`);

        if (!dropdownValue) {
            debug(`[${online_access_username}][${acctNum}] Account not present in dropdown — skipping`);
            continue;
        }

        try {
            await selectAccount(page, dropdownValue, online_access_username);
            if (isHistory) {
                await downloadAllForAccount(page, fileAcctNum, online_access_username);
            } else {
                await downloadLatestForAccount(page, fileAcctNum, online_access_username);
            }
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Get dropdown options ────────────────────────────────────────────────────
// Forces the page onto a state where the account selector is present (the
// AccountSummary page) and returns the list of <option> values.
async function getDropdownAccountOptions(page) {
    if (!(await page.$(SELECTORS.accountDropdown))) {
        await page.goto(SUMMARY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
        await page.waitForSelector(SELECTORS.accountDropdown, { timeout: 30000 });
    }
    return page.evaluate((sel) => {
        const s = document.querySelector(sel);
        return s ? Array.from(s.options).map(o => o.value) : [];
    }, SELECTORS.accountDropdown);
}

// Map a CLI/DB account number to whichever dropdown option's normalized form
// matches it. Returns the dropdown's literal `value` (which is what the
// portal expects when programmatically changing the select) or null.
function resolveDropdownValue(acctNum, dropdownOpts) {
    const target = normalizeAcct(acctNum);
    for (const opt of dropdownOpts) {
        if (normalizeAcct(opt) === target) return opt;
    }
    return null;
}

// ─── Select an account in the dropdown ───────────────────────────────────────
// MSD uses an onchange that wraps __doPostBack in a setTimeout. We set the
// value via the native setter, dispatch a change event, and wait for the page
// to reload (any URL change or a quick networkidle is enough — the form
// posts back to the same URL).
async function selectAccount(page, dropdownValue, username) {
    if (!(await page.$(SELECTORS.accountDropdown))) {
        await page.goto(SUMMARY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
        await page.waitForSelector(SELECTORS.accountDropdown, { timeout: 30000 });
    }

    // If already selected, skip the postback.
    const current = await page.$eval(SELECTORS.accountDropdown, s => s.value);
    if (current === dropdownValue) {
        debug(`[${username}][${dropdownValue}] Already selected`);
        return;
    }

    debug(`[${username}][${dropdownValue}] Switching account from ${current}...`);

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((sel, val) => {
            const s = document.querySelector(sel);
            if (!s) return;
            s.value = val;
            s.dispatchEvent(new Event('change', { bubbles: true }));
        }, SELECTORS.accountDropdown, dropdownValue),
    ]);

    await page.waitForSelector(SELECTORS.accountDropdown, { timeout: 30000 });
    const after = await page.$eval(SELECTORS.accountDropdown, s => s.value);
    if (after !== dropdownValue) {
        throw new Error(`Account switch did not take effect: wanted ${dropdownValue}, got ${after}`);
    }
    await randomSleepDuration(debug, 1, 2);
}

// ─── Read the current Bill History page's rows ───────────────────────────────
// Returns [{date: 'MM/DD/YYYY', billingDate: 'YYYYMMDD', href: 'KubraStatement.aspx?…'}, …]
async function readBillRowsOnCurrentPage(page) {
    return page.evaluate((linkSel) => {
        const links = Array.from(document.querySelectorAll(linkSel));
        return links
            .map(a => {
                const text = a.textContent.trim();
                const m = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
                if (!m) return null;
                const yyyymmdd = `${m[3]}${m[1]}${m[2]}`;
                return { date: text, billingDate: yyyymmdd, href: a.href };
            })
            .filter(Boolean);
    }, SELECTORS.billRowDateLink);
}

// ─── Pager state on BillHistory.aspx ─────────────────────────────────────────
// `Page N of M` is rendered as plain text inside the pager <td>. Read both
// numbers so callers can decide whether to keep advancing without relying on
// signature comparisons alone.
async function getPagerState(page) {
    return page.evaluate(() => {
        const txt = (document.body && document.body.innerText) || '';
        const m = txt.match(/Page\s+(\d+)\s+of\s+(\d+)/);
        // Whether First/Prev/Next/Last are disabled tells us the boundaries
        // without parsing the text — disabled anchors get class
        // "aspNetDisabled" and have href=null.
        const isDisabled = (id) => {
            const el = document.getElementById(id);
            if (!el) return true;
            return /aspNetDisabled/.test(el.className) || !el.getAttribute('href');
        };
        return {
            current: m ? parseInt(m[1], 10) : null,
            total:   m ? parseInt(m[2], 10) : null,
            firstDisabled: isDisabled('body_content_BillingDataGridViewer_DataGridViewer_DataGridViewer_BtnFirst'),
            prevDisabled:  isDisabled('body_content_BillingDataGridViewer_DataGridViewer_DataGridViewer_BtnPrev'),
            nextDisabled:  isDisabled('body_content_BillingDataGridViewer_DataGridViewer_DataGridViewer_BtnNext'),
            lastDisabled:  isDisabled('body_content_BillingDataGridViewer_DataGridViewer_DataGridViewer_BtnLast'),
        };
    });
}

// ─── Click "Next" on the bill history pager ──────────────────────────────────
// Returns true if the page advanced, false if we were already on the last
// page or the postback didn't take. The Next link's href is
// "javascript:__doPostBack('…BtnNext','')", which causes ASP.NET to do a
// full-page form POST navigation — so we MUST pair the trigger with
// `waitForNavigation`. The earlier waitForFunction approach silently failed
// because the page's JS context is destroyed by the navigation.
async function goToNextPage(page, username, acctNum) {
    const before = await getPagerState(page);
    debug(`[${username}][${acctNum}] pager before Next: current=${before.current}/${before.total} nextDisabled=${before.nextDisabled}`);

    if (before.nextDisabled) {
        debug(`[${username}][${acctNum}] Next is disabled — already at last page`);
        return false;
    }
    if (before.current && before.total && before.current >= before.total) {
        debug(`[${username}][${acctNum}] already on last page (${before.current}/${before.total})`);
        return false;
    }

    // Trigger the postback and wait for the form POST to complete.
    //
    // We deliberately do NOT call __doPostBack(...) from inside
    // page.evaluate. ASP.NET's __doPostBack invokes theForm.onsubmit, which
    // on this site is Page_ClientValidate. The MS Ajax / WebForms validation
    // runtime reads `arguments.callee` to identify the validator function,
    // and that throws in strict mode under puppeteer's evaluate wrapper:
    //   "'caller', 'callee', and 'arguments' properties may not be accessed
    //    on strict mode functions or the arguments objects for calls to them"
    // The exception aborts the postback before the form submits and the
    // navigation never fires.
    //
    // Instead, we replicate __doPostBack's body manually: set the two hidden
    // event fields and call form.submit() directly. form.submit() (as
    // opposed to a click on a submit button) does not invoke form.onsubmit,
    // so the broken Page_ClientValidate is never called. The server
    // validates the postback on its own anyway — bypassing the client-side
    // validators is safe for navigation.
    try {
        const triggerTarget = await page.evaluate(() => {
            const byId = document.getElementById('body_content_BillingDataGridViewer_DataGridViewer_DataGridViewer_BtnNext');
            const link = byId || Array.from(document.querySelectorAll('a'))
                .find(a => a.textContent.trim() === 'Next' &&
                           /DataGridViewer_BtnNext/.test(a.getAttribute('href') || ''));
            if (!link) return null;
            const href = link.getAttribute('href') || '';
            const m = href.match(/__doPostBack\('([^']+)'\s*,\s*'([^']*)'\)/);
            return m ? { target: m[1], arg: m[2] } : null;
        });
        if (!triggerTarget) {
            debug(`[${username}][${acctNum}] goToNextPage: could not locate Next __doPostBack target`);
            return false;
        }
        debug(`[${username}][${acctNum}] goToNextPage: posting __EVENTTARGET=${triggerTarget.target}`);

        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate(({ target, arg }) => {
                // Manual ASP.NET WebForms postback — equivalent to
                // __doPostBack() minus the onsubmit/validation path.
                const form = document.getElementById('aspnetForm') || document.forms[0];
                if (!form) throw new Error('aspnetForm not found');
                const setHidden = (name, value) => {
                    let el = form.elements[name];
                    if (!el) {
                        el = document.createElement('input');
                        el.type = 'hidden';
                        el.name = name;
                        form.appendChild(el);
                    }
                    el.value = value;
                };
                setHidden('__EVENTTARGET', target);
                setHidden('__EVENTARGUMENT', arg || '');
                // HTMLFormElement.prototype.submit bypasses onsubmit, which
                // is exactly what we want here.
                HTMLFormElement.prototype.submit.call(form);
            }, triggerTarget),
        ]);
    } catch (e) {
        debug(`[${username}][${acctNum}] goToNextPage: postback navigation failed: ${e.message}`);
        return false;
    }

    // Wait until the new page's pager renders. Defensive — networkidle2
    // should already mean this is done, but a short waitForSelector catches
    // any late-binding.
    await page.waitForSelector(SELECTORS.billRowDateLink, { timeout: 30000 }).catch(() => null);

    const after = await getPagerState(page);
    debug(`[${username}][${acctNum}] pager after  Next: current=${after.current}/${after.total} nextDisabled=${after.nextDisabled}`);

    // Confirm we actually moved forward. If for any reason we landed on the
    // same page number (e.g. Last page bouncing back), report no advance.
    if (before.current && after.current && after.current <= before.current) {
        debug(`[${username}][${acctNum}] page number did not advance (${before.current} -> ${after.current}) — treating as no advance`);
        return false;
    }
    await randomSleepDuration(debug, 1, 2);
    return true;
}

// ─── Single-bill (ongoing) flow: download only the most-recent bill ──────────
async function downloadLatestForAccount(page, acctNum, username) {
    await page.goto(BILL_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.billRowDateLink, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    const rows = await readBillRowsOnCurrentPage(page);
    if (!rows.length) {
        debug(`[${username}][${acctNum}] No bill rows found — skipping`);
        return;
    }

    const latest = rows[0]; // first row is most recent
    debug(`[${username}][${acctNum}] Latest bill: ${latest.date}`);

    await downloadOneBill(page, acctNum, latest, username);
}

// ─── History flow: download every bill across all pages ─────────────────────
async function downloadAllForAccount(page, acctNum, username) {
    await page.goto(BILL_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.billRowDateLink, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Collect rows across all pages first (so we don't lose pagination state
    // while pop-ups are open). Bills are listed newest-first; stop once we
    // have enough to fill HISTORY_MAX_BILLS since Kubra only keeps PDFs for
    // the most recent ~24.
    const allRows = [];
    let pageNum = 1;
    while (true) {
        const rows = await readBillRowsOnCurrentPage(page);
        debug(`[${username}][${acctNum}] HISTORY: page ${pageNum} has ${rows.length} bill(s)`);
        for (const r of rows) {
            if (!allRows.find(x => x.billingDate === r.billingDate)) allRows.push(r);
        }
        if (allRows.length >= HISTORY_MAX_BILLS) {
            debug(`[${username}][${acctNum}] HISTORY: reached cap of ${HISTORY_MAX_BILLS} after page ${pageNum} — stopping pagination`);
            break;
        }
        const advanced = await goToNextPage(page, username, acctNum);
        if (!advanced) break;
        pageNum += 1;
        if (pageNum > 30) {
            debug(`[${username}][${acctNum}] HISTORY: bailout after 30 pages — likely a pagination bug`);
            break;
        }
    }

    // Enforce the cap (in case the last page overshoots: e.g. cap=24 with
    // pages of 10 → after page 3 we have 30 collected; trim to 24).
    if (allRows.length > HISTORY_MAX_BILLS) {
        const dropped = allRows.length - HISTORY_MAX_BILLS;
        allRows.length = HISTORY_MAX_BILLS;
        debug(`[${username}][${acctNum}] HISTORY: trimmed ${dropped} older bill(s) past cap of ${HISTORY_MAX_BILLS}`);
    }

    debug(`[${username}][${acctNum}] HISTORY: collected ${allRows.length} bill(s) across ${pageNum} page(s)`);

    // Re-navigate to history before issuing downloads so any popup hijacking
    // can be cleaned up between iterations.
    for (let i = 0; i < allRows.length; i++) {
        const row = allRows[i];
        debug(`[${username}][${acctNum}] HISTORY: fetching ${i + 1}/${allRows.length} (${row.date})`);
        try {
            // Each download triggers a popup; make sure we're on a stable
            // BillHistory page that knows about this bill date before clicking.
            await ensureBillHistoryContainsDate(page, row, username, acctNum);
            await downloadOneBill(page, acctNum, row, username);
        } catch (err) {
            debug(`[${username}][${acctNum}] HISTORY: failed ${row.date}: ${err.message}`);
        }
        await randomSleepDuration(debug, 1, 3);
    }
}

// Make sure the bill-history page currently shows a link for `row`'s date.
// If not, walk forward through pages until we find it.
async function ensureBillHistoryContainsDate(page, row, username, acctNum) {
    for (let attempt = 0; attempt < 30; attempt++) {
        const rows = await readBillRowsOnCurrentPage(page);
        if (rows.find(r => r.billingDate === row.billingDate)) return;
        const advanced = await goToNextPage(page, username, acctNum);
        if (!advanced) {
            // Loop back to page 1 if we ran off the end on a small history.
            await page.goto(BILL_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
            await page.waitForSelector(SELECTORS.billRowDateLink, { timeout: 30000 });
        }
    }
    throw new Error(`Could not locate bill date ${row.date} on any history page`);
}

// ─── Click a bill date link and capture the PDF from the popup ──────────────
async function downloadOneBill(page, acctNum, row, username) {
    const targetFileName = `${vendor}_${acctNum}_${row.billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // Skip if already downloaded (idempotent re-runs).
    try {
        const stat = await fs.stat(targetFilePath);
        if (stat.size > 1000) {
            debug(`[${username}][${acctNum}] ${row.date}: already saved (${stat.size} bytes), skipping`);
            return;
        }
    } catch (_) { /* not present yet */ }

    debug(`[${username}][${acctNum}] ${row.date}: opening popup...`);

    // Hook the browser-level popup listener BEFORE clicking — the popup
    // target is created synchronously by the click.
    const browser = await browserHelper.getBrowserInstance();
    const popupPromise = new Promise((resolve, reject) => {
        const known = new Set(browser.targets().map(t => t._targetId));
        const timer = setTimeout(() => {
            browser.off('targetcreated', onCreated);
            reject(new Error('Popup never opened'));
        }, 30000);
        const onCreated = (target) => {
            if (target.type() !== 'page') return;
            if (known.has(target._targetId)) return;
            clearTimeout(timer);
            browser.off('targetcreated', onCreated);
            resolve(target);
        };
        browser.on('targetcreated', onCreated);
    });

    // Trigger the click. We dispatch a real click event on the anchor; the
    // browser handles the target=_blank popup creation.
    await page.evaluate((billingDate) => {
        const a = Array.from(document.querySelectorAll('a[href*="KubraStatement.aspx"]'))
            .find(x => {
                const m = (x.getAttribute('href') || '').match(/KubraStatement\.aspx\?(\d{8})/);
                return m && m[1] === billingDate;
            });
        if (!a) throw new Error('Bill link disappeared from page');
        a.click();
    }, row.billingDate);

    const target = await popupPromise;
    debug(`[${username}][${acctNum}] ${row.date}: popup target created, initial url=${target.url() || '(empty)'}`);
    const popupPage = await target.page();
    if (!popupPage) throw new Error('Popup target had no page');

    let buffer;
    try {
        buffer = await captureBillPdfFromPopup(popupPage, `${username}|${acctNum}|${row.date}`);
    } finally {
        try { await popupPage.close(); } catch (_) {}
    }

    if (!buffer || buffer.length < 1000) {
        throw new Error(`PDF buffer too small (${buffer ? buffer.length : 0} bytes)`);
    }
    if (buffer.slice(0, 4).toString('utf8') !== '%PDF') {
        throw new Error(`Downloaded content is not a PDF (first bytes: ${buffer.slice(0, 8).toString('hex')})`);
    }

    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] ${row.date}: saved ${targetFileName} (${buffer.length} bytes)`);
}

// Capture the PDF that the popup downloads/renders. The popup chain is
//   KubraStatement.aspx (MSD) → BillPopLogin.aspx (i-doxs HMAC) → BillPop.aspx
//   (sets session) → __ImageGrabber.axd?…&format=PDFINLINE  (the PDF stream)
//
// The earlier implementation waited for the popup's DOM to contain the
// __ImageGrabber URL. That fails when:
//   * Chrome's built-in PDF viewer takes over the popup (the popup URL ends
//     up being the __ImageGrabber URL directly, and the DOM is just the
//     viewer extension — no <iframe src="…__ImageGrabber…"> to scrape).
//   * BillPop.aspx loads the PDF into an iframe whose src is set late, after
//     the parent document has been fully reported as loaded.
//
// Instead we hook `popupPage.on('response')` immediately and grab the
// response body of the first __ImageGrabber.axd (or application/pdf)
// response. Puppeteer surfaces the body via `response.buffer()` regardless
// of whether Chrome would otherwise render it inline. Fallbacks: an
// in-popup `fetch` against the popup's final URL (if it IS __ImageGrabber),
// then a DOM/iframe scrape.
async function captureBillPdfFromPopup(popupPage, label) {
    debug(`[popup ${label}] attached. initial url=${popupPage.url() || '(empty)'}`);

    let capturedBuffer = null;
    let capturedFromUrl = null;
    // Set when we see a PDF-shaped response whose body we can't pull via
    // CDP (`response.buffer()` fails). That happens when Chrome's built-in
    // PDF viewer takes the bytes and the original network response is
    // evicted before puppeteer asks for it. Once flipped, abandon the
    // response-listener path immediately and let fallback 1 (in-popup
    // fetch) run — waiting longer doesn't help.
    let pdfViewerDetected = false;
    const seenUrls = []; // diagnostic ring buffer

    const onResponse = async (response) => {
        try {
            const url = response.url();
            const status = response.status();
            const headers = response.headers() || {};
            const ct = (headers['content-type'] || '').toLowerCase();
            const cd = headers['content-disposition'] || '';
            const len = headers['content-length'] || '?';
            seenUrls.push({status, ct, len, url: url.slice(0, 240)});
            if (seenUrls.length > 50) seenUrls.shift();

            const isImageGrabber = /__ImageGrabber\.axd/i.test(url);
            const isPdfCt = ct.includes('application/pdf');
            if (!isImageGrabber && !isPdfCt) return;

            debug(`[popup ${label}] candidate response: status=${status} ct="${ct}" cd="${cd}" len=${len} url=${url}`);
            if (status !== 200) return;
            if (capturedBuffer) return; // first valid PDF wins

            let buf;
            try {
                buf = await response.buffer();
            } catch (e) {
                debug(`[popup ${label}] response.buffer() failed: ${e.message}`);
                // We saw a PDF-shaped response but Chrome won't give us its
                // body. The popup is in the PDF-viewer state; further
                // waiting won't recover it. Signal the wait loop to exit
                // so fallback 1 (in-popup fetch) can run right away.
                pdfViewerDetected = true;
                debug(`[popup ${label}] pdf-viewer state detected — abandoning response listener early`);
                return;
            }
            if (!buf || buf.length < 1000) {
                debug(`[popup ${label}] response body too small (${buf ? buf.length : 0} bytes) — ignoring`);
                return;
            }
            if (buf.slice(0, 4).toString('utf8') !== '%PDF') {
                debug(`[popup ${label}] response body not a PDF (first 8 bytes: ${buf.slice(0, 8).toString('hex')}) — ignoring`);
                return;
            }
            capturedBuffer = buf;
            capturedFromUrl = url;
            debug(`[popup ${label}] captured PDF (${buf.length} bytes) from ${url}`);
        } catch (e) {
            debug(`[popup ${label}] onResponse handler threw: ${e && e.message}`);
        }
    };
    popupPage.on('response', onResponse);

    const onFrameNav = (frame) => {
        try { debug(`[popup ${label}] frame nav: ${frame.url()}`); } catch (_) {}
    };
    popupPage.on('framenavigated', onFrameNav);

    // Wait up to 90 s for the PDF response to come through, OR until the
    // response handler tells us we've slipped into PDF-viewer state (no
    // body recoverable via CDP — bail to fallback 1 immediately).
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !capturedBuffer && !pdfViewerDetected) {
        await new Promise(r => setTimeout(r, 500));
    }

    popupPage.off('response', onResponse);
    popupPage.off('framenavigated', onFrameNav);

    if (capturedBuffer) {
        debug(`[popup ${label}] success via response listener (${capturedBuffer.length} bytes)`);
        return capturedBuffer;
    }

    // Diagnostic dump — invaluable when the listener path misses.
    debug(`[popup ${label}] response listener did not capture a PDF in 90s. final popup url=${popupPage.url() || '(empty)'}`);
    debug(`[popup ${label}] last ${seenUrls.length} response(s) seen: ${JSON.stringify(seenUrls)}`);

    // Fallback 1: popup IS the __ImageGrabber URL (Chrome PDF viewer case).
    // Fetch it from inside the popup so cookies attach.
    const finalUrl = popupPage.url() || '';
    if (/__ImageGrabber\.axd/i.test(finalUrl)) {
        debug(`[popup ${label}] fallback: popup is __ImageGrabber URL — in-popup fetch`);
        try {
            const base64 = await popupPage.evaluate(async (url) => {
                const res = await fetch(url, { credentials: 'include' });
                if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
                const ab = await res.arrayBuffer();
                const bytes = new Uint8Array(ab);
                let bin = '';
                const chunk = 8192;
                for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
                return btoa(bin);
            }, finalUrl);
            return Buffer.from(base64, 'base64');
        } catch (e) {
            debug(`[popup ${label}] fallback 1 (in-popup fetch) failed: ${e.message}`);
        }
    }

    // Fallback 2: scrape the popup's main frame + child iframes for an
    // __ImageGrabber URL, then in-popup fetch.
    try {
        const found = await popupPage.evaluate(() => {
            const found = {url: null, where: null};
            const tryHtml = (html, where) => {
                if (found.url || !html) return;
                let m = html.match(/(https?:\/\/[^"'<>\s]*__ImageGrabber\.axd[^"'<>\s]+)/i);
                if (m) { found.url = m[1]; found.where = where; return; }
                m = html.match(/(\/MSD\/Secure\/__ImageGrabber\.axd[^"'<>\s]+)/i);
                if (m) { found.url = new URL(m[1], location.href).href; found.where = where; return; }
            };
            for (const f of Array.from(document.querySelectorAll('iframe, embed, object'))) {
                const u = f.getAttribute('src') || f.getAttribute('data') || '';
                if (/__ImageGrabber\.axd/i.test(u)) {
                    found.url = new URL(u, location.href).href;
                    found.where = `attr:${f.tagName.toLowerCase()}`;
                    return found;
                }
            }
            tryHtml(document.documentElement && document.documentElement.outerHTML, 'main-document');
            if (found.url) return found;
            for (const f of Array.from(document.querySelectorAll('iframe'))) {
                try {
                    const doc = f.contentDocument;
                    if (doc) tryHtml(doc.documentElement && doc.documentElement.outerHTML, `iframe[${f.id || f.name || f.src || ''}]`);
                    if (found.url) return found;
                } catch (_) { /* cross-origin */ }
            }
            return found;
        });
        if (found && found.url) {
            debug(`[popup ${label}] fallback 2: scraped __ImageGrabber from ${found.where}: ${found.url}`);
            const base64 = await popupPage.evaluate(async (url) => {
                const res = await fetch(url, { credentials: 'include' });
                if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
                const ab = await res.arrayBuffer();
                const bytes = new Uint8Array(ab);
                let bin = '';
                const chunk = 8192;
                for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
                return btoa(bin);
            }, found.url);
            return Buffer.from(base64, 'base64');
        }
        debug(`[popup ${label}] fallback 2: DOM scrape found no __ImageGrabber URL`);
    } catch (e) {
        debug(`[popup ${label}] fallback 2 (DOM scrape) failed: ${e.message}`);
    }

    throw new Error(`Could not capture PDF from popup. final_url=${finalUrl} responses_seen=${seenUrls.length}`);
}

main();
