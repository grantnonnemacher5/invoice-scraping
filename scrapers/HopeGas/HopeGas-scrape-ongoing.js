require("dotenv").config();
const debug = require('debug')('ep-scraper:hopegas');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id — update if a real id is assigned
const UTILITY_COMPANY_ID = 1517;

// ─── Verified via Chrome inspection on 2026-04-14 ────────────────────────────
//
// Site: VXengage self-service portal (ASP.NET with jQuery + select2 + SignalR)
//       https://myaccount.hopegas.com/
//
// Login flow:
//   URL: https://myaccount.hopegas.com/
//   1. Fill input[name="username"] (#Login_UserName)
//   2. Fill input[name="Login_Password"] (#Login_Password)
//   3. Click the "Login" link (#login — rendered as an <a>, not a <button>)
//   4. On success lands on /AccountSummary with #accountSelector visible.
//
// Per-account flow (one login can expose many account numbers in
// the #accountSelector <select>):
//   1. Read all option values from #accountSelector — these are the raw
//      account numbers (e.g. "230000006679").
//   2. For each account we want to process:
//      a. If it is NOT the currently-selected option, POST
//         /api/WebApi/RequestBroker with
//           { Actions: "VXengage_UpdateSelectedAccount",
//             SelectedAccountNumber: acctNum }
//         via the page's own requestBroker() helper, then reload
//         /BillingHistory so the server renders the new account's history.
//      b. Read the first (newest) row of the billing-history table.
//         Each row has an anchor with class "viewBillHistory" carrying
//           data-viewbilldate="YYYY-MM-DD"
//           data-invoicenumber="503000183461"
//      c. POST /api/WebApi/RequestBroker with
//           { Actions: "VXengage_ViewBillImage",
//             BillDate, InvoiceNumber }
//         The response's VXengage_ViewBillImage.Images[0].Image contains
//         the bill PDF as a base64 string (starts with "JVBERi0…").
//      d. Decode and save to
//           HopeGas_{acctNum}_{YYYYMMDD}.pdf
//
//   Note: per project rules we do NOT rely on direct navigation / URL
//   hacks wherever a real link/click exists, but the RequestBroker POST is
//   the only way the site itself fetches the PDF (it has no downloadable
//   href — window.open(urls[0].Url) only fires when a separate CDN URL is
//   returned, which this portal does not use). We invoke the same
//   requestBroker() helper the site uses, preserving Token/SitePrefix/etc.

const LOGIN_URL       = "https://myaccount.hopegas.com/";
const BILLING_URL     = "https://myaccount.hopegas.com/BillingHistory";
const ACCT_SUMMARY    = "https://myaccount.hopegas.com/AccountSummary";

const SELECTORS = {
    usernameInput:       '#Login_UserName',
    passwordInput:       '#Login_Password',
    loginButton:         '#login',
    loginSuccess:        '#accountSelector',
    badCredentials:      '.alert-danger, .validation-summary-errors, .text-danger',

    accountSelector:     '#accountSelector',
    // The sidebar groups bill-related links under a Bootstrap "collapse"
    // accordion. The top-level Billing toggle is <a href="#nav-billing-collapse">
    // and must be expanded before the BillingHistory link inside it is
    // rendered to the page (it starts display:none).
    billingNavToggle:    'a[href="#nav-billing-collapse"]',
    billingNavCollapse:  '#nav-billing-collapse',
    billingHistoryLink:  '#nav-billing-collapse a[href="/BillingHistory"]',
    firstBillRow:        'a.viewBillHistory',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector:    SELECTORS.usernameInput,
    passwordSelector:    SELECTORS.passwordInput,
    loginButtonSelector: SELECTORS.loginButton,
    loginSuccessSelector: SELECTORS.loginSuccess,
    badCredentialsSelector: SELECTORS.badCredentials,
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
            await browserHelper.logIn(loginDetails);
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

// ─── Process every account available under one login ─────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // Go to the Billing History page via a real link click. The site renders
    // the page server-side based on the session's selected account, so a
    // full navigation is appropriate here.
    //
    // The BillingHistory link lives inside a collapsed sidebar accordion
    // (`#nav-billing-collapse`, display:none by default). We first click
    // the "Billing" toggle (same action a user takes) so the link becomes
    // visible, then click it.
    await page.waitForSelector(SELECTORS.billingNavToggle, { timeout: 30000 });
    const alreadyExpanded = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        return el.classList.contains('show') || getComputedStyle(el).display !== 'none';
    }, SELECTORS.billingNavCollapse);
    if (!alreadyExpanded) {
        debug(`Expanding Billing sidebar section`);
        await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.billingNavToggle);
        // Wait for the accordion to finish expanding
        await page.waitForFunction((sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            return el.classList.contains('show') && el.offsetHeight > 0;
        }, { timeout: 10000 }, SELECTORS.billingNavCollapse);
    }

    await page.waitForSelector(SELECTORS.billingHistoryLink, { visible: true, timeout: 30000 });
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.billingHistoryLink),
    ]);
    await page.waitForSelector(SELECTORS.accountSelector, { timeout: 30000 });

    // Read the full list of account numbers available in the dropdown.
    const availableAccounts = await page.evaluate((sel) =>
        Array.from(document.querySelectorAll(`${sel} option`))
            .map(o => (o.value || '').trim())
            .filter(Boolean)
    , SELECTORS.accountSelector);
    debug(`[${online_access_username}] Dropdown has ${availableAccounts.length} account(s):`, availableAccounts);

    // Deduplicate the target accounts list
    const uniqueAcctNums = [...new Set((acctNums || []).map(String))];
    // Fallback: if no accounts come from the DB (e.g. first-run or local test),
    // scrape everything visible on the portal so the scraper still produces files.
    const targets = uniqueAcctNums.length ? uniqueAcctNums : availableAccounts;
    debug(`[${online_access_username}] Will process ${targets.length} account(s)`);

    for (const acctNum of targets) {
        if (!availableAccounts.includes(acctNum)) {
            debug(`[${online_access_username}][${acctNum}] Not in portal dropdown — skipping`);
            continue;
        }

        debug(`[${online_access_username}][${acctNum}] Processing`);
        try {
            await downloadForAccount(page, acctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Switch the portal's selected account (session-scoped) ───────────────────
//
// The account dropdown is a select2 widget. Its select2:select handler:
//   1. POSTs { Actions:"VXengage_UpdateSelectedAccount", SelectedAccountNumber }
//      to /api/WebApi/RequestBroker,
//   2. calls updateTemplate("Sidebar") which cascades to
//      updateTemplate("BillingHistory"), re-rendering the <table> in-place.
//
// The page does NOT do a hard navigation on select — and, critically,
// hard-navigating to /BillingHistory immediately after the POST has been
// observed to kick the session back to /Login. So we mirror the site's
// actual UX: change the select value via jQuery and dispatch the
// `change` + `select2:select` events to let the page's own handler drive
// the swap. We then poll the first bill row until its invoice number
// changes, confirming the template re-rendered.
async function selectAccount(page, acctNum, username) {
    const current = await page.evaluate((sel) =>
        (document.querySelector(sel)?.value || '').trim()
    , SELECTORS.accountSelector);

    if (current === acctNum) {
        debug(`[${username}][${acctNum}] Already selected — skipping switch`);
        return;
    }

    // Capture the currently-shown invoice number so we can detect when the
    // template has re-rendered with the new account's data.
    const prevInvoice = await page.evaluate((sel) =>
        document.querySelector(sel)?.getAttribute('data-invoicenumber') || ''
    , SELECTORS.firstBillRow);

    debug(`[${username}][${acctNum}] Switching selected account via select2`);
    const res = await page.evaluate((sel, target) => {
        if (typeof jQuery !== 'function' && typeof $ !== 'function') {
            return { ok: false, reason: 'no-jQuery' };
        }
        const $sel = $(sel);
        if (!$sel.length) return { ok: false, reason: 'selector-missing' };
        $sel.val(target);
        $sel.trigger('change');
        // select2:select carries an event object; shape matches what the
        // portal's own handler reads via $(this).val().
        $sel.trigger({ type: 'select2:select' });
        return { ok: true, value: $sel.val() };
    }, SELECTORS.accountSelector, acctNum);

    if (!res || !res.ok) {
        throw new Error(`Failed to switch account: ${JSON.stringify(res)}`);
    }

    // Wait for the billing history table to re-render.
    const deadline = Date.now() + 30000;
    let rendered = false;
    while (Date.now() < deadline) {
        const state = await page.evaluate((selSel, rowSel) => ({
            selected: document.querySelector(selSel)?.value || '',
            invoice:  document.querySelector(rowSel)?.getAttribute('data-invoicenumber') || '',
        }), SELECTORS.accountSelector, SELECTORS.firstBillRow);
        if (state.selected === acctNum && state.invoice && state.invoice !== prevInvoice) {
            rendered = true;
            break;
        }
        await sleep(500);
    }

    if (!rendered) {
        throw new Error(`Account switch did not re-render billing history within 30s`);
    }
    debug(`[${username}][${acctNum}] Account switch confirmed`);
}

// ─── Download the most recent bill PDF for one account ───────────────────────
async function downloadForAccount(page, acctNum, username) {
    // 1. Switch the portal's active account.
    await selectAccount(page, acctNum, username);

    // 2. Make sure the billing-history table is rendered.
    await page.waitForSelector(SELECTORS.firstBillRow, { visible: true, timeout: 30000 });

    // 3. Pull invoice metadata off the first (newest) row.
    const invoiceInfo = await page.evaluate((sel) => {
        const a = document.querySelector(sel);
        if (!a) return null;
        return {
            billDate: a.getAttribute('data-viewbilldate'),      // "YYYY-MM-DD"
            invoiceNumber: a.getAttribute('data-invoicenumber'),
        };
    }, SELECTORS.firstBillRow);

    if (!invoiceInfo || !invoiceInfo.billDate || !invoiceInfo.invoiceNumber) {
        debug(`[${username}][${acctNum}] No billing-history row — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Newest bill: ${invoiceInfo.invoiceNumber} @ ${invoiceInfo.billDate}`);

    // 4. Ask the RequestBroker for the bill PDF. We can't simulate the click
    //    with a real navigation here — the site's own click handler calls
    //    onViewBill() → requestBroker() with the same payload we send below.
    const bill = await page.evaluate(async (billDate, invoiceNumber) => {
        if (typeof requestBroker !== 'function') {
            return { ok: false, reason: 'no-requestBroker' };
        }
        const r = {
            Actions: "VXengage_ViewBillImage",
            BillDate: billDate,
            InvoiceNumber: invoiceNumber,
        };
        try {
            const resp = await requestBroker(r, true, null);
            const v = resp && resp.VXengage_ViewBillImage;
            if (!v) return { ok: false, reason: 'no-VXengage_ViewBillImage', keys: Object.keys(resp || {}) };
            // Prefer inline base64 image (what this portal actually returns).
            const img = (v.Images && v.Images.length && v.Images[0].Image) || null;
            const extUrl = v.Url || (v.Urls && Object.keys(v.Urls).length === 1 && v.Urls[0] && v.Urls[0].Url) || null;
            return { ok: true, base64: img, url: extUrl, errMsg: v.ErrorMessage || null };
        } catch (e) {
            return { ok: false, reason: String(e && e.message || e) };
        }
    }, invoiceInfo.billDate, invoiceInfo.invoiceNumber);

    if (!bill || !bill.ok) {
        throw new Error(`Bill fetch failed: ${JSON.stringify(bill)}`);
    }

    let pdfBuffer = null;
    if (bill.base64) {
        // Strip any whitespace/linebreaks the server inserted into the base64.
        const cleaned = bill.base64.replace(/\s+/g, '');
        pdfBuffer = Buffer.from(cleaned, 'base64');
    } else if (bill.url) {
        // Rare fallback: a CDN URL (not used by this portal at the time of
        // verification, but handled for completeness). Same-session fetch.
        debug(`[${username}][${acctNum}] Using CDN URL ${bill.url}`);
        const base64 = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunk = 8192;
            for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            return btoa(binary);
        }, bill.url);
        pdfBuffer = Buffer.from(base64, 'base64');
    }

    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(`PDF buffer suspiciously small (${pdfBuffer ? pdfBuffer.length : 'null'} bytes)`);
    }

    // Quick integrity check: real PDFs start with "%PDF".
    if (pdfBuffer.slice(0, 4).toString() !== '%PDF') {
        throw new Error('Fetched bill is not a valid PDF (bad magic bytes)');
    }

    const invoiceDate = formatDate(invoiceInfo.billDate);           // YYYY-MM-DD → YYYYMMDD
    const fileName    = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    const filePath    = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, pdfBuffer);
    debug(`[${username}][${acctNum}] Saved: ${fileName} (${pdfBuffer.length} bytes)`);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Accepts "YYYY-MM-DD", "YYYY-MM-DDTHH:mm:ss", or "M/D/YYYY" → YYYYMMDD
function formatDate(str) {
    if (!str) return 'unknown';
    let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}${m[2].padStart(2, '0')}${m[3].padStart(2, '0')}`;
    m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return `${m[3]}${m[1].padStart(2, '0')}${m[2].padStart(2, '0')}`;
    return str.replace(/[^\d]/g, '');
}

main();
