require("dotenv").config();
const debug = require('debug')('ep-scraper:ccec');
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

// utility_company_id = 1121
const UTILITY_COMPANY_ID = 1121;

// ─── Verified via Chrome inspection on 2026-03-30 ────────────────────────────
//
// Site: Carroll Electric Cooperative Corporation (CCEC)
//       ASP.NET / DotNetNuke portal at myaccount.carrollecc.com
//
// Login flow:
//   URL: https://www.carrollecc.com/
//   Form fields: #textUserName (Account # / User ID), #textPassword
//   Form action: https://myaccount.carrollecc.com/onlineportal/LoginValidate.aspx?feature=1
//   Form target: _blank  ← opens a NEW WINDOW on submit
//   Success: wait for #idviewall (account selector button) on the new page
//
// All 13 accounts share one login (username: 6027165005).
//
// Per-account flow:
//   1. Navigate to https://myaccount.carrollecc.com/onlineportal/Billing-Payments
//   2. For each account number:
//      a. Call linksel("6027165-001") via page.evaluate() to switch accounts
//         - Works for ANY account number, even those not in the top-5 dropdown
//         - Triggers an AJAX update, page content refreshes in-place
//      b. Wait for #idviewall button text to contain the account number
//      c. Wait for .toggle-heading buttons to render
//      d. Parse bill date from first .toggle-heading containing "Bill:"
//         - Format: "MM/DD/YY Bill: $X.XX" → YYYYMMDD
//      e. Open a new page in the same browser context
//      f. Set up request listener for /PDFTEMP/ URLs before navigating
//      g. Navigate to ViewPdfBills.aspx?idx=0 (idx=0 = most recent bill)
//         - Page auto-POSTs via ShowPDF() on load, server generates PDF in /PDFTEMP/
//      h. Capture the PDFTEMP URL from the request listener
//      i. Fetch PDF bytes via fetch(pdfUrl, {credentials:'include'}) on the bill page
//      j. Save as CCEC_{acctNum}_{YYYYMMDD}.pdf
//      k. Close the bill page

const LOGIN_URL = 'https://ebill.blueridge.coop/onlineportal/Customer-Login';
const BILLING_URL = 'https://ebill.blueridge.coop/onlineportal/Billing-Payments';
const VIEW_BILL_URL = 'https://ebill.blueridge.coop/onlineportal/DesktopModules/Customizations/ViewMyBill/ViewPdfBills.aspx?idx=0';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

            const billingPage = await loginAndGetPortalPage(
                browserHelper,
                loginAccount.online_access_username,
                loginAccount.online_access_password
            );
            browserHelper.page = billingPage;

            await scrapeAllAccounts(browserHelper, acctNums);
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

// ─── Login: navigate homepage, fill form, wait for new window ─────────────────
// The homepage form has target="_blank", so submitting it opens a NEW window.
// We listen for targetcreated on the browser context to capture it.
async function loginAndGetPortalPage(browserHelper, username, password) {
    const page = browserHelper.page;
    const context = page.browserContext();

    debug(`[${username}] Navigating to login page: ${LOGIN_URL}`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);

    // Fill credentials
    await page.waitForSelector('#txtUsername', { visible: true, timeout: 20000 });
    await page.evaluate((u) => {
        document.getElementById('txtUsername').value = u;
    }, username);
    await page.evaluate((p) => {
        document.getElementById('txtPassword').value = p;
    }, password);
    await randomSleepDuration(debug, 1, 2);

    // Listen for the new tab that the form target="_blank" will create
    const newPagePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for portal window')), 30000);
        context.once('targetcreated', target => {
            clearTimeout(timer);
            resolve(target.page());
        });
    });

    // Submit the form via evaluate (rule: always click using evaluate)
    debug(`[${username}] Submitting login form...`);
    await page.evaluate(() => document.querySelector('form').submit());

    // Wait for the new portal window
    const portalPage = await newPagePromise;
    await portalPage.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

    // Wait for the account selector to confirm login success
    debug(`[${username}] Waiting for portal page to load...`);
    await portalPage.waitForSelector('#idviewall', { visible: true, timeout: 30000 });
    debug(`[${username}] Logged in successfully — portal page ready`);

    return portalPage;
}

// ─── Process all accounts for this login ──────────────────────────────────────
async function scrapeAllAccounts(browserHelper, acctNums) {
    const { page } = browserHelper;

    debug(`Navigating to Billing & Payments: ${BILLING_URL}`);
    await page.goto(BILLING_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('#idviewall', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    for (const acctNum of acctNums) {
        debug(`\n[${acctNum}] Processing account...`);
        try {
            await downloadBillForAccount(browserHelper, String(acctNum));
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Switch to an account, find bill date, download PDF ───────────────────────
async function downloadBillForAccount(browserHelper, acctNum) {
    const { page } = browserHelper;

    // ── 1. Switch account ─────────────────────────────────────────────────────
    await switchAccount(page, acctNum);

    // ── 2. Get bill date ──────────────────────────────────────────────────────
    const billDate = await getBillDate(page, acctNum);
    if (!billDate) {
        debug(`[${acctNum}] No bill date found — skipping`);
        return;
    }
    debug(`[${acctNum}] Most recent bill date: ${billDate}`);

    // ── 3. Check View Bill link is present ────────────────────────────────────
    const hasViewBill = await page.evaluate(() => {
        const link = document.getElementById('vbLinkBtn0');
        return !!link;
    });
    if (!hasViewBill) {
        debug(`[${acctNum}] No View Bill link found — skipping`);
        return;
    }

    // ── 4. Open a new page in the same context to load the bill PDF page ──────
    const context = page.browserContext();
    const billPage = await context.newPage();
    await billPage.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

    try {
        const pdfUrl = await capturePdfUrl(billPage, acctNum);
        if (!pdfUrl) {
            debug(`[${acctNum}] Could not capture PDFTEMP URL — skipping`);
            return;
        }
        debug(`[${acctNum}] PDF URL captured: ...${pdfUrl.slice(-60)}`);

        // ── 5. Fetch PDF bytes using session cookies ──────────────────────────
        const buffer = await fetchPdfBuffer(billPage, pdfUrl, acctNum);
        if (!buffer || buffer.length < 1000) {
            debug(`[${acctNum}] PDF too small (${buffer?.length} bytes) — skipping`);
            return;
        }

        // ── 6. Save file ──────────────────────────────────────────────────────
        const fileName = `${vendor}_${acctNum}_${billDate}.pdf`;
        const filePath = path.join(browserHelper.__downloadPath, fileName);
        await fs.writeFile(filePath, buffer);
        debug(`[${acctNum}] Saved: ${fileName} (${buffer.length} bytes)`);
    } finally {
        await billPage.close().catch(() => {});
    }
}

// ─── Switch to a specific account using linksel() ─────────────────────────────
// linksel() is a page-global JS function that makes an AJAX call to update the
// server-side session and refreshes the billing content in-place.
async function switchAccount(page, acctNum) {
    const currentText = await page.evaluate(() => {
        const btn = document.getElementById('idviewall');
        return btn ? btn.textContent.trim() : '';
    });

    if (currentText.includes(acctNum)) {
        debug(`[${acctNum}] Already selected`);
        return;
    }

    debug(`[${acctNum}] Switching account (currently: "${currentText.substring(0, 30)}")`);
    await page.evaluate((acct) => linksel(acct), acctNum);

    // Wait for the account selector button text to update
    await page.waitForFunction(
        (acct) => {
            const btn = document.getElementById('idviewall');
            return btn && btn.textContent.includes(acct);
        },
        { timeout: 20000 },
        acctNum
    );

    // Wait for billing history to re-render
    await page.waitForSelector('.toggle-heading', { timeout: 15000 });
    await randomSleepDuration(debug, 1, 2);
    debug(`[${acctNum}] Account switched successfully`);
}

// ─── Read the most recent bill date from the billing history ──────────────────
// Billing history buttons have class "toggle-heading" and text like:
//   "03/27/26 Bill: $2,495.11"  (MM/DD/YY format)
// We find the first one containing "Bill:" and parse its date.
async function getBillDate(page, acctNum) {
    const raw = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('.toggle-heading'));
        const billBtn = btns.find(b => b.textContent.includes('Bill:'));
        return billBtn ? billBtn.textContent.trim() : null;
    });

    if (!raw) {
        debug(`[${acctNum}] No billing history found`);
        return null;
    }

    // Parse "03/27/26" → "20260327"
    const match = raw.match(/(\d{2})\/(\d{2})\/(\d{2})/);
    if (!match) {
        debug(`[${acctNum}] Could not parse date from: "${raw}"`);
        return null;
    }

    const [, month, day, year] = match;
    return `20${year}${month}${day}`;
}

// ─── Navigate to ViewPdfBills.aspx and capture the PDFTEMP URL ───────────────
// The page auto-POSTs via ShowPDF() on load. The server generates the bill PDF
// in /onlineportal/PDFTEMP/ and the browser is redirected there.
// We intercept the network request to capture the URL before it resolves.
async function capturePdfUrl(billPage, acctNum) {
    let pdfUrl = null;

    const pdfUrlPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`[${acctNum}] Timed out waiting for PDFTEMP URL`)),
            30000
        );
        billPage.on('request', req => {
            if (req.url().includes('/PDFTEMP/') && req.url().endsWith('.pdf')) {
                clearTimeout(timer);
                pdfUrl = req.url();
                resolve(pdfUrl);
            }
        });
    });

    debug(`[${acctNum}] Navigating to ViewPdfBills.aspx...`);
    // Use domcontentloaded — page will self-POST and redirect, don't wait for network idle
    await billPage.goto(VIEW_BILL_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    await pdfUrlPromise;
    return pdfUrl;
}

// ─── Fetch PDF bytes via in-page fetch (carries session cookies) ──────────────
async function fetchPdfBuffer(page, pdfUrl, acctNum) {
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
        return Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }
}

main();
