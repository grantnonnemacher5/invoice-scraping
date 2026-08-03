require("dotenv").config();
const debug = require('debug')('ep-scraper:stlouispark');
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

const UTILITY_COMPANY_ID = 79;

const startUrl = "https://www.invoicecloud.com/portal/(S(jofd1iob3qrmncrylu22utdv))/2/Site2.aspx?g=78924ab6-cc4b-48e4-8c47-4bdda488bfd5";

const selectors = {
    payNow: "#ctl00_ctl00_cphBody_cphBodyLeft_lnkExpressPay",
    acctInput: "#ctl00_ctl00_cphBody_cphBodyLeft_ctrlVSInputs_rptInputs_ctl01_txtValue",
    submitLoginButton: "#ctl00_ctl00_cphBody_cphBodyLeft_btnSearch",
    firstBillRow: "tr.odd",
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

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {
        LOCATING_INSTRUCTIONS_TEXT: "pay now",
    });

    // Usernames with "@" are email-based logins handled by a different flow.
    const accountsToProcess = uniqueAccounts.filter(a => !a.online_access_username?.includes('@'));
    const skipped = uniqueAccounts.length - accountsToProcess.length;
    debug(`${accountsToProcess.length} account(s) to process (skipped ${skipped} with "@" in username)`);

    for (const account of accountsToProcess) {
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

    // Solve the invisible reCAPTCHA before submitting. No-op when the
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
        debug(`No bill rows found for ${online_access_username}`);
        return;
    }

    const acctNum = await firstRow.$eval('td:nth-child(3)', td => td.textContent.trim());
    const rawInvoiceDate = await firstRow.$eval('td:nth-child(6)', td => td.textContent.trim());
    debug(`raw invoice date: ${rawInvoiceDate}`);
    const invoiceDate = DateTime.fromFormat(rawInvoiceDate, 'M/d/yyyy').toFormat('yyyyMMdd');

    const newFileName = `${vendor}_${acctNum || online_access_username}_${invoiceDate}.pdf`;
    debug(`target filename: ${newFileName}`);

    // Find the PDF link by href — the Actions cell has several primary-action
    // links (Pay, View, etc.); only the View one points at pdf.aspx.
    const pdfUrl = await firstRow.$$eval('a', as => {
        const link = as.find(a => a.href && a.href.includes('pdf.aspx'));
        return link ? link.href : null;
    });
    if (!pdfUrl) {
        throw new Error(`No pdf.aspx link found in first row`);
    }

    // In-page fetch with session cookies (same-origin — invoicecloud.com).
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
