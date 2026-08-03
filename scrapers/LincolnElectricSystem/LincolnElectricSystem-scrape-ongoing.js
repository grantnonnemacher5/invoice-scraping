require("dotenv").config();
const debug = require('debug')('ep-scraper:lincolnelectricsystem');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
    sleep,
} = require("../../helpers/scraperHelpers");
const { DateTime } = require("luxon");
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 46 (from CSV)
const UTILITY_COMPANY_ID = 46;
const SCRAPER_ID = 0; // not well-maintained per project conventions

// ─── Verified via Chrome inspection on 2026-03-28 ────────────────────────────
//
// Portal: Smart Energy Water (SEW) platform at myaccount.les.com
// This is a Landlord/Portfolio account (LL-Portal) with 7 sub-accounts.
//
// Login flow:
//   URL: https://myaccount.les.com/Portal/
//   1. Fill #txtLogin (username) and #txtpwd (password)
//   2. Click #btnlogin (submit)
//   3. Redirected to LL-Portal/PDashboard.aspx (Landlord dashboard)
//
// Per-account flow (all accounts share one login):
//   1. Navigate to LL-Portal/BillingHistory.aspx
//   2. Wait for #tblBillingHistory (DataTables, client-side, all 167 rows in memory)
//   3. Use DataTables .search(acctNum).draw() to filter to the target account
//   4. The first visible row is the most recent bill; it has attributes:
//        utilityaccountnumber="000XXXXXXXXX" (12-digit zero-padded)
//        invoiceid="ISU..."
//        startdate="MM/DD/YYYY" (statement date)
//   5. Click the row to expand; a nested <tr> appears with a.detailedPDF
//   6. Click a.detailedPDF → BillReport() synchronously creates a hidden form
//        (AccountNo, InvoiceId, StartDate, EndDate, ExpirationDate) and submits it
//        to BillReport.aspx with target="_blank" (opens a stray new tab)
//   7. Immediately read the newly created form from the DOM, then fetch
//        BillReport.aspx via fetch() in the same page context (shares session
//        cookies). This avoids a race condition with the _blank tab.
//   8. BillReport.aspx responds with raw application/pdf binary
//   9. Save as LincolnElectricSystem_{acctNum}_{YYYYMMDD}.pdf
//
// Account number mapping: DB stores e.g. "300804605", portal uses "000300804605"
//   → pad DB account number to 12 digits with leading zeros for portal matching
//
// Key selectors:
//   Login:            #txtLogin, #txtpwd, #btnlogin
//   Table:            #tblBillingHistory tbody tr[invoiceid]
//   Row attributes:   utilityaccountnumber, invoiceid, startdate
//   PDF link:         a.detailedPDF (inside expanded nested tr)
//   PDF POST target:  https://myaccount.les.com/LL-Portal/BillReport.aspx

const LOGIN_URL = 'https://myaccount.les.com/Portal/';
const BILLING_HISTORY_URL = 'https://myaccount.les.com/LL-Portal/BillingHistory.aspx';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,      // puppeteer-extra-plugin-stealth for bot mitigation
    __useDefaultUserAgent: true,  // let stealth plugin manage the user agent
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Unique logins: ${uniqueAccounts.length}`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();
            await login(page, loginAccount);
            await scrapeLogin(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ─────────────────────────────────────────────────────────────────────
async function login(page, loginAccount) {
    const { online_access_username, online_access_password } = loginAccount;
    debug(`[${online_access_username}] Navigating to login page...`);

    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#txtLogin', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 3, 5);

    // Clear and fill username
    await page.evaluate(() => { document.querySelector('#txtLogin').value = ''; });
    await page.type('#txtLogin', online_access_username, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    // Fill password
    await page.type('#txtpwd', online_access_password, { delay: 150 });
    await randomSleepDuration(debug, 2, 3);

    // Submit and wait for navigation to dashboard
    debug(`[${online_access_username}] Submitting login...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }),
        page.evaluate(() => document.querySelector('#btnlogin').click()),
    ]);

    // Verify we're on the LL-Portal dashboard
    const currentUrl = page.url();
    if (!currentUrl.toLowerCase().includes('ll-portal') && !currentUrl.toLowerCase().includes('pservice')) {
        throw new Error(`Login failed — unexpected post-login URL: ${currentUrl}`);
    }
    debug(`[${online_access_username}] Logged in successfully → ${currentUrl}`);
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount) {
    const { online_access_username } = loginAccount;

    const accounts = await db('utility_accounts')
        .where('utility_company_id', UTILITY_COMPANY_ID)
        .where('online_access_username', online_access_username)
        .where('status', 'Active')
        .select('id', 'acct_num', 'latest_invoice_date');

    debug(`[${online_access_username}] ${accounts.length} account(s) to process`);

    for (const acct of accounts) {
        debug(`[${online_access_username}][${acct.acct_num}] Processing...`);
        try {
            await downloadBillForAccount(page, acct, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acct.acct_num}] Error: ${err.message}`);
            await savePuppeteerError(
                {
                    utility_company_scraper_id: SCRAPER_ID,
                    online_access_username,
                    acct_num: acct.acct_num,
                    screenshots: browserHelper.screenshotLog,
                },
                err
            );
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadBillForAccount(page, acct, username) {
    // Portal zero-pads account numbers to 12 digits; DB stores without leading zeros
    const portalAcctNum = acct.acct_num.replace(/\D/g, '').padStart(12, '0');

    // ── 1. Navigate to billing history ────────────────────────────────────────
    debug(`[${username}][${acct.acct_num}] Navigating to billing history...`);
    await page.goto(BILLING_HISTORY_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for the DataTable to render at least one row
    await page.waitForSelector('#tblBillingHistory tbody tr[invoiceid]', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 2. Filter DataTable to this account and find the most recent row ───────
    // DataTable is client-side (bServerSide: false) with all rows in memory.
    // Sort by statement date descending (col 2), search col 0 (Account Number) for
    // the exact zero-padded account number. Column-specific search avoids false matches.
    debug(`[${username}][${acct.acct_num}] Filtering table for account ${portalAcctNum}...`);
    await page.evaluate((acctNum) => {
        var table = $('#tblBillingHistory').DataTable();
        table.order([2, 'desc']).columns(0).search(acctNum).draw();
    }, portalAcctNum);

    // Wait for a visible row matching this account to appear in the DOM
    await page.waitForFunction((acctNum) => {
        var row = document.querySelector('#tblBillingHistory tbody tr[utilityaccountnumber="' + acctNum + '"]');
        return row !== null && row.offsetParent !== null;
    }, { timeout: 15000 }, portalAcctNum);
    await randomSleepDuration(debug, 1, 2);

    // ── 3. Read row data (most recent bill is first after date-desc sort) ──────
    const rowData = await page.evaluate((acctNum) => {
        var rows = Array.from(document.querySelectorAll(
            '#tblBillingHistory tbody tr[utilityaccountnumber="' + acctNum + '"]'
        ));
        if (!rows.length) return null;
        var row = rows[0]; // most recent (table sorted date desc)
        return {
            rowId: row.id,
            invoiceId: row.getAttribute('invoiceid'),
            startDate: row.getAttribute('startdate'), // "MM/DD/YYYY"
        };
    }, portalAcctNum);

    if (!rowData || !rowData.rowId) {
        throw new Error(`No billing row found in table for account ${portalAcctNum}`);
    }
    debug(`[${username}][${acct.acct_num}] Found row ${rowData.rowId}: invoiceId=${rowData.invoiceId} startDate=${rowData.startDate}`);

    // ── 4. Click the row to expand the detail panel ────────────────────────────
    debug(`[${username}][${acct.acct_num}] Expanding row...`);
    await page.evaluate((rowId) => {
        var row = document.getElementById(rowId);
        if (row) row.click();
    }, rowData.rowId);

    // Wait for the PDF link to appear in the expanded nested row
    await page.waitForFunction((rowId) => {
        var row = document.getElementById(rowId);
        if (!row) return false;
        var next = row.nextElementSibling;
        return next && next.querySelector('a.detailedPDF') !== null;
    }, { timeout: 15000 }, rowData.rowId);
    await randomSleepDuration(debug, 1, 2);

    // ── 5. Click PDF link → read populated form data → fetch PDF ─────────────
    //
    // Clicking a.detailedPDF calls BillReport() which synchronously creates a
    // hidden <form action="BillReport.aspx" target="_blank"> with all fields
    // populated (AccountNo, InvoiceId, StartDate, EndDate, ExpirationDate) and
    // calls form.submit(). We read that form immediately after the click (it
    // stays in the DOM), then fetch the PDF directly via fetch() in the same
    // page context — inheriting the authenticated session cookies.
    //
    // This sidesteps a race condition where the _blank tab's PDF response
    // arrives before waitForResponse can be attached to the new page.
    debug(`[${username}][${acct.acct_num}] Clicking PDF link and fetching PDF...`);

    const pdfResult = await page.evaluate(async () => {
        // Click — BillReport() fires synchronously, creating the form + submitting it
        var link = document.querySelector('a.detailedPDF');
        if (!link) return { error: 'a.detailedPDF not found' };
        link.click();

        // The form is appended to the DOM; grab the last one (most recently created)
        var forms = Array.from(document.querySelectorAll('form[action*="BillReport"]'));
        var form = forms[forms.length - 1];
        if (!form) return { error: 'No BillReport form found after click' };

        var params = new URLSearchParams();
        Array.from(form.querySelectorAll('input')).forEach(function (inp) {
            if (inp.name) params.append(inp.name, inp.value);
        });

        // Fetch the PDF — same session cookies, same endpoint used by the form
        var response = await fetch('https://myaccount.les.com/LL-Portal/BillReport.aspx', {
            method: 'POST',
            body: params,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        if (!response.ok) return { error: 'HTTP ' + response.status };

        var arrayBuffer = await response.arrayBuffer();
        var bytes = new Uint8Array(arrayBuffer);

        // Base64-encode in chunks to avoid call-stack overflow on large PDFs.
        // CHUNK must be a multiple of 3 so no chunk (except the last) gets
        // mid-string '=' padding — concatenated padded chunks produce corrupt base64.
        var b64 = '';
        var CHUNK = 3 * 8192; // 24576 — divisible by 3
        for (var i = 0; i < bytes.length; i += CHUNK) {
            b64 += btoa(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length))));
        }
        return { b64: b64, size: bytes.length };
    });

    if (!pdfResult || pdfResult.error) {
        throw new Error(`PDF fetch failed: ${pdfResult?.error || 'unknown error'}`);
    }

    // Close the stray _blank tab that BillReport() opened (we don't need it)
    await sleep(500);
    const allPages = await browserHelper.browser.pages();
    for (const p of allPages) {
        try {
            const u = p.url();
            if (p !== page && (u.includes('BillReport') || u === 'about:blank')) {
                await p.close();
            }
        } catch (_) { /* ignore */ }
    }

    const pdfBuffer = Buffer.from(pdfResult.b64, 'base64');
    if (pdfBuffer.length < 1000) {
        throw new Error(`PDF buffer too small (${pdfBuffer.length} bytes) — likely an error response`);
    }

    // ── 8. Save the PDF ────────────────────────────────────────────────────────
    // Date: startdate attribute is "MM/DD/YYYY" (statement date) → "YYYYMMDD"
    const billDate = DateTime.fromFormat(rowData.startDate, 'MM/dd/yyyy').toFormat('yyyyMMdd');
    const cleanAcctNum = acct.acct_num.replace(/[\/\\:\s]/g, '-');
    const targetFileName = `${vendor}_${cleanAcctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${username}][${acct.acct_num}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

main();
