require("dotenv").config();
const debug = require('debug')('ep-scraper:newkentcountyva');
const path = require('path');
const fs = require('fs').promises;
const { DateTime } = require('luxon');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const UTILITY_COMPANY_ID = 1473;

// Stable entry point — InvoiceCloud redirects to a session-tokened URL.
const startUrl = "https://www.invoicecloud.com/newkentcountyva";

// ─── Verified via Chrome inspection on 2026-04-29 ────────────────────────────
//
// Flow:
//   1. Navigate to startUrl → "Pay or View Bills" landing page
//   2. Click "Pay Now" (Express Pay) → customerlocator.aspx form
//   3. Fill single field "Account Number-Customer Number" (the full account
//      number including the property prefix, e.g. "310043-10376")
//   4. Page is gated by an invisible reCAPTCHA v2 — solved via
//      puppeteer-extra-plugin-recaptcha when TWO_CAPTCHA_API_KEY is set.
//   5. Click "Search Invoices" → customerlocatorresults1.aspx
//   6. Results grid (#dgResults1) is sorted by Due Date DESC by default,
//      so the first data row (tr.odd) is the most recent invoice.
//   7. The "View" link in the Actions column has href=pdf.aspx?InvoiceGUID=…
//      and target=_blank.  We bypass the new-tab open by fetching the PDF
//      directly with the page's session cookies (same-origin).
//
// Bills grid columns:
//   1 = Select checkbox          5 = Bill Number
//   2 = Invoice description      6 = Due Date (M/d/yyyy)
//   3 = Customer No (suffix only — NOT the full account number)
//   4 = Owner                    7 = Bill Total
//                                8 = Amount Due
//                                9 = Actions (a.primary-action → pdf.aspx)

const selectors = {
    payNow: "#ctl00_ctl00_cphBody_cphBodyLeft_lnkExpressPay",
    acctInput: "#ctl00_ctl00_cphBody_cphBodyLeft_ctrlVSInputs_rptInputs_ctl01_txtValue",
    submitLoginButton: "#ctl00_ctl00_cphBody_cphBodyLeft_btnSearch",
    firstBillRow: "#ctl00_ctl00_cphBody_cphBodyLeft_dgResults1 tr.odd",
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __downloadPath: null,
    __enablePageDebugging: false,
    __requiresRecaptchaSolver: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 0,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// CLI override: any args after the script path are treated as account numbers
// to scrape directly, bypassing the DB lookup.  Useful for smoke-testing.
//   e.g.  node NewKentCountyVA-PayNow.js 310043-10376
const cliAccountNumbers = process.argv.slice(2).filter(a => /^[\w-]+$/.test(a));

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    let uniqueAccounts;
    if (cliAccountNumbers.length) {
        debug(`CLI override — scraping ${cliAccountNumbers.length} account(s): ${cliAccountNumbers.join(', ')}`);
        uniqueAccounts = cliAccountNumbers.map(acct => ({ online_access_username: acct }));
    } else {
        ({ uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {
            LOCATING_INSTRUCTIONS_TEXT: "pay now",
            dateThreshold: 60
        }));
    }

    debug(`${uniqueAccounts.length} account(s) to process`);

    for (const account of uniqueAccounts) {
        const { online_access_username } = account;
        debug(`\n\nSTART: ===== ${vendor} | ${online_access_username} =====`);

        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username,
        };

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await scrapeAccount(browserHelper, online_access_username);
        } catch (err) {
            debug(`Error scraping ${online_access_username}:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeAccount(browserHelper, online_access_username) {
    const page = browserHelper.page;

    debug(`Navigating to portal...`);
    await page.goto(startUrl, { waitUntil: 'networkidle2' });
    await page.waitForSelector(selectors.payNow, { timeout: 180000 });

    await Promise.all([
        page.click(selectors.payNow),
        page.waitForSelector(selectors.acctInput, { timeout: 60000 }),
    ]);

    await page.type(selectors.acctInput, online_access_username, { delay: 80 });

    // Solve the invisible reCAPTCHA before submitting.  No-op when the
    // recaptcha plugin isn't loaded (e.g. TWO_CAPTCHA_API_KEY missing) — the
    // user must then complete any challenge manually in the headed browser.
    if (typeof page.solveRecaptchas === 'function') {
        debug('Solving reCAPTCHA...');
        await page.solveRecaptchas();
        debug('reCAPTCHA solved');
    }

    await Promise.all([
        page.click(selectors.submitLoginButton),
        page.waitForNavigation({ waitUntil: 'networkidle0' }),
    ]);

    await page.waitForSelector(selectors.firstBillRow, { timeout: 30000 });

    const firstRow = await page.$(selectors.firstBillRow);
    if (!firstRow) {
        debug(`No bill rows for ${online_access_username}`);
        return;
    }

    const rawDueDate = await firstRow.$eval('td:nth-child(6)', td => td.textContent.trim());
    const billNumber = await firstRow.$eval('td:nth-child(5)', td => td.textContent.trim());
    debug(`raw due date: ${rawDueDate} | bill #${billNumber}`);
    const invoiceDate = DateTime.fromFormat(rawDueDate, 'M/d/yyyy').toFormat('yyyyMMdd');

    // td:nth-child(3) shows only the customer-number suffix ("10376") — not
    // the full account ("310043-10376") — so we name the file from the
    // username (which IS the full account number we typed into the form).
    const newFileName = `${vendor}_${online_access_username}_${invoiceDate}.pdf`;
    debug(`target filename: ${newFileName}`);

    // Find the PDF link by href (the Actions cell has several primary-action
    // links — Pay, View, Find Related, Remind Me — only the View one points
    // at pdf.aspx).
    const pdfUrl = await firstRow.$$eval('a', as => {
        const link = as.find(a => a.href && a.href.includes('pdf.aspx'));
        return link ? link.href : null;
    });
    if (!pdfUrl) {
        throw new Error(`No pdf.aspx link found in first row`);
    }

    // In-page fetch with session cookies (same-origin — invoicecloud.com).
    // Verified live: returns application/pdf with Content-Disposition
    // filename={billNumber}.pdf.
    const base64 = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        // Verify %PDF magic bytes
        if (bytes.length < 4 || bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) {
            throw new Error(`Response is not a PDF (${bytes.length} bytes)`);
        }
        let binary = '';
        const chunk = 8192;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
        }
        return btoa(binary);
    }, pdfUrl);

    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length < 1000) {
        throw new Error(`PDF too small (${buffer.length} bytes)`);
    }

    const filePath = path.join(browserHelper.__downloadPath, newFileName);
    await fs.writeFile(filePath, buffer);
    debug(`Saved: ${newFileName} (${buffer.length} bytes)`);
}

main();
