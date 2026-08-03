require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofatlanta');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 7, // TODO update this
    __customLoginWaitOptions: {timeout: 60 * 1000},
    // Force a wide desktop viewport. Puppeteer's default is 800x600, which
    // collapses this site's sidebar and reflows the dashboard so the page's
    // "Pay My Bill" button matches ahead of the Bills & Payment tab. A
    // 1920x1080 viewport mirrors the layout in a fullscreen Chrome window.
    defaultViewport: {width: 1920, height: 1080},
    headless: false
}

let loginDetails = {
    loginUrl: 'https://payatlwateronline.com',
    usernameSelector: '#accessCode',
    passwordSelector: '#password',
    loginButtonSelector: '#login-form .btn-primary',
    loginSuccessSelector: '.pull-right a.refreshAccountButton',
    badCredentialsSelector: ".alert-danger strong",
    invalidFormDataEntered: '.help-block[id$="-error"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountsTableRowSelector: '#accountTable a[href*="?para=selectAccount"]',
    // Sidebar "Bills & Payment" tab. Was a[onclick*="viewMyBills"] under the old
    // dashboard, but that selector now matches the "Pay My Bill" button (the
    // payment flow), which doesn't load the bill iframe. The sidebar tab is the
    // entry point for #iframe-BILLINQ.
    viewAccountBillsSelector: 'a[href="#tabs-BILLINQ"]',
    billRowsSelector: '#billTable tbody tr',
    noBillsFoundSelector: '[name="billSelect"] .alert-info',
    billTableColumnSelector: '#billTable thead th',
    billDateColumnSelector: 'td:nth-child(2)',
    downloadBillAnchorSelector: 'a[onclick*="eBillViewerServlet"]',
    billTableIframeSelector: "#iframe-BILLINQ"
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(193, {dateThreshold: 5});

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 7, //TODO: Update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);
    const accounts = await getAllAccounts(page);
    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        if (!acctNums.some(acctNum => acctNum.includes(`${accounts[i].accountNumber}`))) continue
        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);

        const account = accounts[i];
        await scrapeAccount(page, account);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);
        await randomSleepDuration(debug, 5, 10);
    }

}

async function scrapeAccount(page, account) {

    try {

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening account's page...`);
        debug(`navigating to ${account.href}`)
        await Promise.all([
            page.goto(account.href),
            page.waitForNavigation({waitUntil: 'load', timeout: 60000}),
        ])

        await page.waitForSelector(dashboardSelectors.viewAccountBillsSelector);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening account's bills page...`);
        debug(`Clicking Bills & Payment tab...`)
        // The bills tab uses jQuery to lazily insert #iframe-BILLINQ on activation.
        // page.click() (CDP mouse event) does not reliably trigger the handler under
        // native Chrome / puppeteer 22+; the underlying anchor.click() does. Verified
        // live: anchor.click() inserts the iframe + populates 16 rows within ~1s.
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewAccountBillsSelector);

        await page.waitForSelector(dashboardSelectors.billTableIframeSelector);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: #iframe-BILLINQ inserted`);

        // Read the bill table by reaching into iframe.contentDocument from the
        // parent's main world, NOT through the iframe's puppeteer Frame. When jQuery
        // dynamically inserts the iframe and sets its src in the same JS turn, the
        // Frame's isolated world (used by Frame.waitForSelector / Frame.$$) ends up
        // permanently bound to the about:blank initial document while the main
        // world tracks the real navigation. Confirmed via diag log: iframe.evaluate
        // (main world) saw 16 rows while iframe.waitForSelector timed out at 30s on
        // the same selector. The iframe is same-origin, so reading contentDocument
        // from the parent works cleanly.
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: waiting for bill table inside iframe (parent-document poll)`);
        await page.waitForFunction(({billTableIframeSelector, billRowsSelector, noBillsFoundSelector}) => {
            const f = document.querySelector(billTableIframeSelector);
            const doc = f && f.contentDocument;
            if (!doc) return false;
            return doc.querySelectorAll(billRowsSelector).length > 0
                || !!doc.querySelector(noBillsFoundSelector);
        }, {timeout: 30000}, dashboardSelectors);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: bill table loaded, extracting latest bill`);
        const billInfo = await page.evaluate(({billTableIframeSelector, billRowsSelector, billDateColumnSelector, downloadBillAnchorSelector}) => {
            const f = document.querySelector(billTableIframeSelector);
            const doc = f && f.contentDocument;
            if (!doc) return {hasBills: false, error: 'no contentDocument'};
            const rows = doc.querySelectorAll(billRowsSelector);
            if (!rows.length) return {hasBills: false};
            const firstRow = rows[0];
            const dateCell = firstRow.querySelector(billDateColumnSelector);
            const dlAnchor = firstRow.querySelector(downloadBillAnchorSelector);
            return {
                hasBills: true,
                billCount: rows.length,
                billDateRaw: dateCell ? dateCell.innerText.trim() : null,
                onclickAttr: dlAnchor ? dlAnchor.getAttribute('onclick') : null,
            };
        }, dashboardSelectors);

        if (!billInfo.hasBills) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: No bills found (${billInfo.error || 'empty table'})`);
            return;
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Found ${billInfo.billCount} bills, latest dated ${billInfo.billDateRaw}`);

        const billDate = formatDateToYYYYMMDD(billInfo.billDateRaw);
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;

        // Extract PDF URL from MM_openBrWindow('<path>', ...) onclick handler.
        const onclickMatch = billInfo.onclickAttr?.match(/MM_openBrWindow\('([^']+)'/);
        const billPDFLink = onclickMatch ? `${loginDetails.loginUrl}${onclickMatch[1]}` : null;
        debug(`billPDFLink`, billPDFLink)
        if (!billPDFLink) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Returning... (no PDF link in onclick=${billInfo.onclickAttr})`);
            return;
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Built billPDFLink OK`, billPDFLink);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Started downloading bill : ${billFileName}`);

        await downloadPDFToDisk(page, account, billPDFLink, billFileName);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Finished downloading bill : ${billFileName}`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    try {
        await page.waitForSelector(dashboardSelectors.accountsTableRowSelector);
        return await page.evaluate((accountsTableRowSelector) => {
            const accountsList = Array.from(document.querySelectorAll(accountsTableRowSelector));
            return accountsList.map(account => {
                return {
                    accountNumber: account.innerText?.trim(),
                    href: account.href
                }
            });
        }, dashboardSelectors.accountsTableRowSelector);
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error getting accounts!`, e);
        return []
    }
}

// Stream the bill PDF straight to disk via Node, bypassing Chrome's built-in
// PDF viewer. Under bundled chromium-for-testing, page.goto(billPDFLink) used
// to land an `eBill.pdf` file in the download dir; native Chrome instead hands
// application/pdf responses (no Content-Disposition: attachment) to the viewer
// and never fires a download event. The bill URL is same-origin to the logged-
// in session, so downloadUrlToFile's default cookie-forwarding handles auth.
async function downloadPDFToDisk(page, account, billPDFLink, billFileName) {
    const userAgent = await page.evaluate(() => navigator.userAgent);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: streaming PDF directly to disk`);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: source URL: ${billPDFLink}`);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: target file: ${billFileName}`);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: user-agent: ${userAgent}`);
    const writtenPath = await browserHelper.downloadUrlToFile(billPDFLink, billFileName, { userAgent });
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: PDF saved to ${writtenPath}`);
    return writtenPath;
}

main()
