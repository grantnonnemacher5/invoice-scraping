require("dotenv").config();
const debug = require('debug')('ep-scraper:wssc');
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

// utility_company_id from the input CSV — WSSC = 166
const UTILITY_COMPANY_ID = 166;

// ─── Verified via Chrome inspection on 2026-04-14 ────────────────────────────
//
// Site: WSSC Water self-service portal (Apache MyFaces JSF)
//       https://my.wsscwater.com/
//
// Login  — VERIFIED
//   URL:  https://my.wsscwater.com/selfcare/views/public/login/login.faces
//   Inputs:  #j_username, #j_password
//   Button:  #submit
//   Error:   span.ui-message-error-detail  (div.ui-message-error wrapper)
//   Success: redirect to /WSSCBillPay/views/customers/wsscaccountmain.faces
//
// Account list  — VERIFIED
//   URL:  /WSSCBillPay/views/customers/wsscaccountmain.faces
//   Form: AcctListForm, table with one <tr> per account.
//   Every row carries the 10-digit account number as plain text
//   (e.g. "1295730000").
//   Each row has an AJAX "View" button whose id ends with
//   ":SelMgmtAcctButton" (e.g. j_id_5i:8:SelMgmtAcctButton). Clicking it
//   expands that row and reveals a "View Bill" button whose id ends with
//   ":ViewBillMgmtAcctButton". Clicking "View Bill" POSTs AcctListForm and
//   navigates to the bills page.
//
// Bills page  — VERIFIED
//   URL:  /WSSCBillPay/views/customers/vieworpaybill.faces
//   Table columns (newest first): Bill Period | Bill Type | Amount Due |
//                                  Due Date   | PDF Bill
//   Each row has a "Download Bill" <a> whose onclick is
//       myfaces.oam.submitForm('{formId}', '{clickedLinkId}', '_new', [])
//   with target='_new' so the browser opens a new tab for the PDF. We
//   mirror what myfaces.oam.submitForm does internally: POST the form
//   with the same 3 hidden inputs plus `{formId}:_idcl={clickedLinkId}`.
//   With those params, the server streams the PDF as
//   Content-Type: application/pdf.  (Without the :_idcl param the server
//   returns the re-rendered view HTML — that was the failure path we hit
//   while reverse-engineering.)
//   Back-link: "My Accounts" <a id="j_id_p"> (generated, so match by text).
//
// Project rules honored:
//   • All clicks go through page.evaluate().
//   • Human-style nav: View → View Bill → download → My Accounts.
//   • Security question answer (if ever prompted): "Olive".

const LOGIN_URL       = "https://my.wsscwater.com/selfcare/views/public/login/login.faces";
const ACCOUNT_LIST_URL = "https://my.wsscwater.com/WSSCBillPay/views/customers/wsscaccountmain.faces";
const BILLS_URL       = "https://my.wsscwater.com/WSSCBillPay/views/customers/vieworpaybill.faces";

const SELECTORS = {
    // Login
    usernameInput:         '#j_username',
    passwordInput:         '#j_password',
    loginButton:           '#submit',
    loginSuccess:          'a[href*="logout" i], a[href*="Logout" i]',
    badCredentials:        '.ui-message-error-detail, .ui-message-error',

    // Optional security question prompt (answer: "Olive")
    securityAnswerInput:   'input[id*="securityAnswer" i], input[name*="securityAnswer" i], input[id*="security_answer" i]',
    securitySubmitButton:  'button[id*="securitySubmit" i], input[type="submit"][value*="Submit" i], #submit',

    // Account list — each account row
    selectAccountButton:   '[id$=":SelMgmtAcctButton"]',     // "View"
    viewBillButton:        '[id$=":ViewBillMgmtAcctButton"]', // "View Bill"

    // Bills page rows
    downloadBillLink:      'a[onclick*="submitForm"]',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector:      SELECTORS.usernameInput,
    passwordSelector:      SELECTORS.passwordInput,
    loginButtonSelector:   SELECTORS.loginButton,
    loginSuccessSelector:  SELECTORS.loginSuccess,
    badCredentialsSelector: SELECTORS.badCredentials,
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID, {dateThreshold: 30});
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: loginDetails.online_access_username,
        };

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            // Security-question prompt is uncommon for WSSC but the project
            // contract says: always answer "Olive".
            await answerSecurityQuestionIfPresent(browserHelper.page);

            await scrapeLogin(browserHelper.page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError(
                { ...baseError, screenshots: browserHelper.screenshotLog },
                err,
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Security-question handler (answer "Olive") ───────────────────────────────
async function answerSecurityQuestionIfPresent(page) {
    const hasPrompt = await page.evaluate((sel) =>
        !!document.querySelector(sel), SELECTORS.securityAnswerInput);
    if (!hasPrompt) return;

    debug('Security question prompt detected — answering "Olive"');
    await page.evaluate((inputSel) => {
        const el = document.querySelector(inputSel);
        if (!el) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, 'Olive');
        el.dispatchEvent(new Event('input',  { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, SELECTORS.securityAnswerInput);

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.securitySubmitButton),
    ]);
}

// ─── Iterate the accounts under a single login ───────────────────────────────
async function scrapeLogin(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;
    const targets = Array.isArray(acct_nums) && acct_nums.length
        ? [...new Set(acct_nums.map(String))]
        : [];

    // Ensure we're on the account list (usually the default landing page).
    if (!/wsscaccountmain\.faces/.test(page.url())) {
        debug(`[${online_access_username}] Navigating to account list (${page.url()})`);
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
            page.evaluate((url) => { window.location.assign(url); }, ACCOUNT_LIST_URL),
        ]);
    }

    // Read the visible account numbers (10-digit strings) from the list so
    // we can cleanly skip targets that aren't present (e.g. removed / closed).
    const visible = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('tr'));
        const out = [];
        for (const r of rows) {
            const btn = r.querySelector('[id$=":SelMgmtAcctButton"]');
            if (!btn) continue;
            const m = r.textContent.match(/\b(\d{10})\b/);
            if (m) out.push(m[1]);
        }
        return out;
    });
    debug(`[${online_access_username}] ${visible.length} account(s) visible in portal:`, visible.slice(0, 10), visible.length > 10 ? '…' : '');

    const toProcess = targets.length
        ? targets.filter(a => visible.includes(a))
        : visible;

    if (targets.length && toProcess.length < targets.length) {
        const missing = targets.filter(a => !visible.includes(a));
        debug(`[${online_access_username}] Skipping accounts not visible in portal:`, missing);
    }
    debug(`[${online_access_username}] Will process ${toProcess.length} account(s):`, toProcess);

    for (const acctNum of toProcess) {
        try {
            await downloadForAccount(page, acctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError(
                { online_access_username, acct_num: acctNum, screenshots: browserHelper.screenshotLog },
                err,
            );
            // Best-effort recovery: go back to the account list so the next
            // account doesn't inherit whatever state the error left behind.
            await returnToAccountList(page).catch(() => null);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Download the newest bill PDF for one account ────────────────────────────
async function downloadForAccount(page, acctNum, username) {
    const tag = `[${username}][${acctNum}]`;

    // 1. On the account list, click "View" for this account's row. This is
    //    an AJAX call that expands the row and reveals "View Bill".
    await ensureOnAccountList(page);
    debug(`${tag} Clicking "View" in account row`);
    const viewClicked = await page.evaluate((acct, viewSel) => {
        const row = Array.from(document.querySelectorAll('tr'))
            .find(tr => tr.textContent.includes(acct) && tr.querySelector(viewSel));
        if (!row) return false;
        const btn = row.querySelector(viewSel);
        if (!btn) return false;
        btn.click();
        return true;
    }, acctNum, SELECTORS.selectAccountButton);
    if (!viewClicked) throw new Error(`Row for ${acctNum} not found on account list`);

    // 2. Wait for the row to gain the "View Bill" button.
    await page.waitForFunction((acct, vbSel) => {
        const row = Array.from(document.querySelectorAll('tr'))
            .find(tr => tr.textContent.includes(acct));
        return !!row && !!row.querySelector(vbSel);
    }, { timeout: 30000 }, acctNum, SELECTORS.viewBillButton);
    await sleep(500);

    // 3. Click "View Bill" — this does a full form POST and navigates to
    //    /WSSCBillPay/views/customers/vieworpaybill.faces
    debug(`${tag} Clicking "View Bill"`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((acct, vbSel) => {
            const row = Array.from(document.querySelectorAll('tr'))
                .find(tr => tr.textContent.includes(acct) && tr.querySelector(vbSel));
            row.querySelector(vbSel).click();
        }, acctNum, SELECTORS.viewBillButton),
    ]);

    if (!/vieworpaybill\.faces/.test(page.url())) {
        throw new Error(`Expected to land on bills page; got ${page.url()}`);
    }

    // 4. Read the newest row's dates and the form/link ids we need to POST.
    const billInfo = await page.evaluate((linkSel) => {
        const links = Array.from(document.querySelectorAll(linkSel))
            .filter(a => /download bill/i.test(a.textContent || ''));
        if (!links.length) return null;
        const parseDate = (txt) => {
            if (!txt) return null;
            const m = txt.match(/(\d{1,2})-(\d{1,2})-(\d{4})/) ||
                      txt.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
            if (m) return `${m[3]}${m[1].padStart(2,'0')}${m[2].padStart(2,'0')}`;
            const m2 = txt.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
            if (m2) return `${m2[1]}${m2[2].padStart(2,'0')}${m2[3].padStart(2,'0')}`;
            return null;
        };
        // For each link, parse the onclick to extract (formId, clickedLinkId)
        // and pick up the row's Bill-Period-end date and Due Date.
        const rows = links.map(a => {
            const onclick = a.getAttribute('onclick') || '';
            // myfaces.oam.submitForm('j_id_3h','j_id_3j:0:j_id_4m','_new',[])
            const m = onclick.match(/submitForm\('([^']+)'\s*,\s*'([^']+)'/);
            const tr = a.closest('tr');
            const cells = tr ? Array.from(tr.querySelectorAll('td')).map(td => td.textContent.trim()) : [];
            // cells: [Bill Period, Bill Type, Amount Due, Due Date, PDF Bill]
            const billPeriod = cells[0] || '';
            const dueDateCell = cells[3] || '';
            // Bill Period is typically "MM-DD-YYYY - MM-DD-YYYY".
            // Prefer the *end* date (2nd date in the cell) as the invoice date.
            const periodDates = (billPeriod.match(/\d{1,2}-\d{1,2}-\d{4}/g) || []).map(parseDate);
            const periodEnd = periodDates[periodDates.length - 1] || null;
            return {
                formId: m ? m[1] : null,
                clickedId: m ? m[2] : null,
                periodEnd,
                dueDate: parseDate(dueDateCell),
            };
        });
        // The table lists newest first, so links[0] is the newest bill.
        return rows[0] && rows.filter(r => r.formId && r.clickedId);
    }, SELECTORS.downloadBillLink);

    const newest = Array.isArray(billInfo) ? billInfo[0] : null;
    if (!newest) throw new Error('No downloadable bill rows found on bills page');
    debug(`${tag} Newest bill: periodEnd=${newest.periodEnd} dueDate=${newest.dueDate} form=${newest.formId} id=${newest.clickedId}`);

    const billDate = newest.periodEnd || newest.dueDate;
    if (!billDate) throw new Error('Could not parse a Bill Period or Due Date for the newest row');

    // 5. Fetch the PDF by POSTing the form the same way MyFaces does.
    //    The critical parameter is `{formId}:_idcl={clickedLinkId}`.
    debug(`${tag} Fetching bill PDF via in-session POST`);
    const base64 = await page.evaluate(async (formId, clickedId) => {
        const form = document.getElementById(formId);
        if (!form) throw new Error(`Form ${formId} not found`);
        const fd = new FormData(form);
        fd.append(`${formId}:_idcl`, clickedId);
        const res = await fetch(form.action, {
            method: 'POST',
            body: new URLSearchParams([...fd]),
            credentials: 'include',
            headers: { 'Accept': 'application/pdf,*/*' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let binary = '';
        const chunk = 8192;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
    }, newest.formId, newest.clickedId);

    const pdfBuffer = Buffer.from(base64, 'base64');
    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(`PDF buffer suspiciously small (${pdfBuffer ? pdfBuffer.length : 'null'} bytes)`);
    }
    if (pdfBuffer.slice(0, 4).toString() !== '%PDF') {
        throw new Error('Response is not a valid PDF (bad magic bytes) — likely stale ViewState or MyFaces param mismatch');
    }

    const fileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, pdfBuffer);
    debug(`${tag} Saved: ${fileName} (${pdfBuffer.length} bytes)`);

    // 6. Return to the account list for the next iteration.
    await returnToAccountList(page);
}

// ─── Navigation helpers ──────────────────────────────────────────────────────
async function ensureOnAccountList(page) {
    if (/wsscaccountmain\.faces/.test(page.url())) return;
    await returnToAccountList(page);
}

async function returnToAccountList(page) {
    // Prefer the in-page "My Accounts" link (human navigation).
    const clicked = await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(a => /\bmy accounts\b/i.test(a.textContent || ''));
        if (link) { link.click(); return true; }
        return false;
    });
    if (clicked) {
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null);
    } else {
        // Fallback: direct navigation (should rarely trigger).
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
            page.evaluate((url) => { window.location.assign(url); }, ACCOUNT_LIST_URL),
        ]);
    }
    await page.waitForSelector(SELECTORS.selectAccountButton, { timeout: 30000 });
}

main();
