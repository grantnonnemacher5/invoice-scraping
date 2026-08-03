require("dotenv").config()
const debug = require('debug')('ep-scraper:wisconsinpublicservice');
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');

const fsPromise = require('fs').promises;

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    __requiresStealth: true,
    // headless: false

}

let loginDetails = {
    loginUrl: 'https://www.we-energies.com/secure/auth/l/acct/summary_accounts.aspx',
    usernameSelector: "input[name*='Sign in name']",
    passwordSelector: "input[name*='Password']",
    loginButtonSelector: 'button#next',
    loginSuccessSelector: 'li#accountLink',
    badCredentialsSelector: ".errors-container p",
    invalidFormDataEntered: ".email-errors-container p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    lastBillDateSelector: '[id*="tdLastBillDate"] span',
    viewBillSelector: 'a[href*="BillPdf?billid"]',
    itemsPerPageSelectSelector: 'select[name*="resultsPerPage"]',
    nextPageSelector: 'a.pagerForward',
    selectAccountsSelector: 'a[href*="summary_accounts.aspx"]',
    accountRowChildSelector: '.selectableRow:nth-child(___ACCOUNT_ROW_INDEX___) input[type="submit"]',
    accountRowSelector: '.selectableRow',
    totalAccountsNumberSelector: '[id*="lblResultList"]',
    pageIndex: 1,
    totalPagesCount: "unknown",
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********']

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(61, {EXCLUDED_USERNAMES, dateThreshold: 28});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 51,
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, account.acct_nums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {
    await randomSleepDuration(debug, 5,10)

    // Check if this is a single-account login (no account list / summary page)
    const isSingleAccount = !(await page.$(dashboardSelectors.totalAccountsNumberSelector));

    if (isSingleAccount) {
        debug(`[${loginDetails.online_access_username}]: Single-account login detected — skipping account selection...`);
        // For single-account logins, we land directly on the account dashboard.
        // Use the first account number from the DB record.
        const accountNumber = acctNums[0] || 'unknown';
        await scrapeAccount(page, accountNumber);
        return;
    }

    console.log("getting total pages...")
    dashboardSelectors.totalPagesCount = await getTotalPagesCount(page);
    console.log("total pages count", dashboardSelectors.totalPagesCount)
    debug(`[${loginDetails.online_access_username}]: Selecting 50 accounts per page... (to minimize back & fourth navigation)`);
    await Promise.all([
        page.select(dashboardSelectors.itemsPerPageSelectSelector, '50'),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ]);

    await randomSleepDuration(debug);

    debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START]`);
    await scrapeAccountsFromPage(page, acctNums);                                               // <-- scrape 1st page
    debug(`[${loginDetails.online_access_username}]:[page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END`);

    while (await page.$(dashboardSelectors.nextPageSelector)) {                       // <-- if there is a next page, scrape it as well
        dashboardSelectors.pageIndex++;
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START]`);
        await Promise.all([
            page.click(dashboardSelectors.nextPageSelector),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ]);
        await randomSleepDuration(debug);
        await scrapeAccountsFromPage(page, acctNums);
        debug(`[${loginDetails.online_access_username}]:[page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END`);
    }
}

async function getTotalPagesCount(page) {
    let totalAccountsCount = await page.$eval(dashboardSelectors.totalAccountsNumberSelector, el => el?.innerText);
    totalAccountsCount = Number(totalAccountsCount?.split('of')[1]?.replace(/account(.*)$/, '').trim());
    if (isNaN(totalAccountsCount)) {
        debug(`[${loginDetails.online_access_username}]: Could not parse total accounts count...`);
        return "unknown";
    } else {
        debug(`[${loginDetails.online_access_username}]: Found ${totalAccountsCount} accounts in total... | ${Math.ceil(totalAccountsCount / 50)} pages...`);
        return Math.ceil(totalAccountsCount / 50);
    }
}

async function scrapeAccountsFromPage(page, acctNums)  {

    // get the number of accounts on this page
    const accountsRows = await page.$$(dashboardSelectors.accountRowSelector);
    const accountNumbers = accountsRows.length;

    debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Found ${accountNumbers} accounts on this page...`);

    for (let i = 0; i < accountNumbers; i++) {
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START ACCOUNT ${i + 1}/${accountNumbers}...`);
        // get the account number from the account row
        const accountRowElement = await page.$(dashboardSelectors.accountRowChildSelector.replace('___ACCOUNT_ROW_INDEX___', i + 1));
        const accountNumber = accountRowElement ? await page.evaluate(el => el.value, accountRowElement) : null;

        if (!accountNumber || !acctNums.includes(accountNumber)) {
            debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: No account number found for row ${i + 1}!`);
            continue;
        }
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: accountNumber found: ${accountNumber}...`);

        // click on account row
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Clicking account: ${accountNumber}...`);
        await Promise.all([
            page.click(`${dashboardSelectors.accountRowSelector}:nth-child(${i + 1})`),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Clicked account: ${accountNumber}...`);

        await scrapeAccount(page, accountNumber);
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END ACCOUNT ${i + 1}/${accountNumbers}...`);
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Going back to accounts page...`);
        await Promise.all([
            page.click(dashboardSelectors.selectAccountsSelector),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])
        
        debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Back to accounts page...`);
        await randomSleepDuration(debug);
        debug(`[${loginDetails.online_access_username}]: Selecting 50 accounts per page... (to minimize back & fourth navigation)`);
        await Promise.all([
            page.select(dashboardSelectors.itemsPerPageSelectSelector, '50'),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ]);
        await randomSleepDuration(debug);
    }

}

async function scrapeAccount(page, accountNumber) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Scraping account: ${accountNumber}...`);

    const viewBillButton = await page.$(dashboardSelectors.viewBillSelector);
    if (!viewBillButton) {
        debug(`[${accountNumber}]: No invoices found for account!`);
        return;
    }

    const invoiceDate = await page.$eval(dashboardSelectors.lastBillDateSelector, el => el?.textContent);
    const formattedInvoiceDate = await formatInvoiceDate(invoiceDate);
    if (!formattedInvoiceDate) {
        debug(`[${accountNumber}]: No invoice date found for account!`);
        return;
    }

    debug(`[${accountNumber}]: Found invoice date: ${formattedInvoiceDate}`);

    // Read the PDF URL off the link and fetch it from inside the authenticated page,
    // rather than clicking the link. The previous flow relied on the click navigating
    // to the BillPdf URL and Chrome auto-downloading the response (because bundled
    // Chromium-for-Testing has the PDF viewer disabled). With native Chrome the viewer
    // renders the PDF inline and the navigation lands the page on the viewer — no file
    // is written, and the subsequent "go back" navigation also breaks. Fetching the
    // URL ourselves keeps us on the bills page and bypasses Chrome's PDF viewer.
    const pdfUrl = await viewBillButton.evaluate(el => el.href);

    let result;
    try {
        result = await page.evaluate(async (url) => {
            const r = await fetch(url, { credentials: 'include' });
            if (!r.ok) throw new Error(`HTTP ${r.status} fetching PDF`);
            const cd = r.headers.get('content-disposition') || '';
            const buf = new Uint8Array(await r.arrayBuffer());
            // Sanity-check magic bytes so we don't save an HTML error page as a .pdf
            if (!(buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46)) {
                const ct = r.headers.get('content-type') || '';
                throw new Error(`Response is not a PDF (content-type=${ct})`);
            }
            let binary = '';
            for (let i = 0; i < buf.byteLength; i++) binary += String.fromCharCode(buf[i]);
            return { contentDisposition: cd, base64: btoa(binary) };
        }, pdfUrl);
    } catch (e) {
        debug(`[${accountNumber}]: Downloading the pdf ERROR`, e);
        return;
    }

    // Server filename is in Content-Disposition (e.g. "inline;filename=bill5911857039.pdf")
    const invoiceFileNameFromServer = (result.contentDisposition.split('filename=')[1] || '').replace(/"/g, '').trim();
    if (!invoiceFileNameFromServer) {
        debug(`[${accountNumber}]: could not parse the invoice's file name!`);
        return;
    }
    debug(`[${accountNumber}]: invoiceFileNameFromServer: ${invoiceFileNameFromServer}`);

    const invoiceNumber = invoiceFileNameFromServer.replace(/bill|\.pdf/g, '').trim();
    const targetBillFileName = `${vendor}_${accountNumber}_${formattedInvoiceDate}_${invoiceNumber}.pdf`;

    debug(`[${accountNumber}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);

    await fsPromise.writeFile(
        path.join(browserHelper.__downloadPath, targetBillFileName),
        Buffer.from(result.base64, 'base64')
    );
    debug(`[${accountNumber}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);

}

async function formatInvoiceDate(invoiceDate) {
    const parts = invoiceDate?.split('/');
    if (!parts || parts.length !== 3) {
        debug(`formatInvoiceDate: invalid date format: ${invoiceDate}`);
        return;
    }
    return `${parts[2]}${parts[0].padStart(2, '0')}${parts[1].padStart(2, '0')}`;
}

main()
