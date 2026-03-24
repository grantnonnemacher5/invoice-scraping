require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofminneapolis');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 7, // TODO update this
    __customLoginWaitOptions: {timeout: 60 * 1000},
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    // headless: false
}

let loginDetails = {
    loginUrl: 'https://ub.minneapolismn.gov',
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
    viewAccountBillsSelector: '#viewCurrentBillButton_0',
    billRowsSelector: '#billTable tbody tr',
    noBillsFoundSelector: '[name="billSelect"] .alert-info',
    billTableColumnSelector: '#billTable thead th',
    billDateColumnSelector: 'td:nth-child(2)',
    downloadBillAnchorSelector: 'a[onclick*="eBillViewerServlet"]',
    billTableIframeSelector: "#iframe-BILLINQ",
    accountLengthSelector: 'select[aria-controls="accountTable"]'
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(111);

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
        await Promise.all([
            page.goto(account.href),
            page.waitForNavigation({waitUntil: 'load', timeout: 60000}),
        ])

        await page.waitForSelector(dashboardSelectors.viewAccountBillsSelector);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening account's bills page...`);
        await page.click(dashboardSelectors.viewAccountBillsSelector);

        // await page.waitForSelector(dashboardSelectors.billTableIframeSelector);

        // debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: getting bill info from iframe`);
        // const frame = await page.$(dashboardSelectors.billTableIframeSelector);

        // const iframe = await frame.contentFrame();

        // await iframe.waitForSelector([dashboardSelectors.billRowsSelector, dashboardSelectors.noBillsFoundSelector].join());

        // const bills = await iframe.$$(dashboardSelectors.billRowsSelector);

        // if (!bills.length) {
        //     debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: No bills found`);
        //     return;
        // }
        // // get latest bill
        // const latestBill = bills[0];

        // const billDateRaw = await latestBill.$eval(dashboardSelectors.billDateColumnSelector, el => el.innerText)
        // const billDate = formatDateToYYYYMMDD(billDateRaw);
        // Wait for the element to be present (adjust timeout if needed)
        await page.waitForSelector('#my_account_current_due_date strong', { timeout: 30000 });

        // Extract and parse the date in one evaluate call
        const billDate = await page.evaluate(() => {
            const el = document.querySelector('#my_account_current_due_date strong');
            if (!el) {
                throw new Error('Due date element not found');
            }

            const text = el.textContent.trim(); // e.g., "Jan 23, 2026"

            // Parse the date string (JavaScript Date handles "MMM DD, YYYY" format reliably)
            const date = new Date(text);

            if (isNaN(date.getTime())) {
                throw new Error(`Invalid date format: ${text}`);
            }

            // Format as YYYYMMDD using locale that outputs YYYY-MM-DD, then remove dashes
            // 'en-CA' (Canadian English) reliably produces YYYY-MM-DD
            return date.toLocaleDateString('en-CA').replace(/-/g, '');
        });


        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;
        const downloadedFileName = "eBill.pdf";
        await page.click(dashboardSelectors.viewAccountBillsSelector);

        // const billPDFLink = await getBillDirectPDFLink(latestBill);
        // if (!billPDFLink) {
        //     debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Returning...`);
        //     return;
        // }
        // debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Built billPDFLink OK`, billPDFLink);
        debug(`[${account.online_access_username}]: Started downloading bill : ${billFileName}`);

        // await openPDFPage(page, account, billPDFLink);

        await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName, billFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);
        debug(`[${account.online_access_username}]: Finished downloading bill : ${billFileName}`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    try {
        if (await page.$(dashboardSelectors.accountLengthSelector)) {
            await page.select(dashboardSelectors.accountLengthSelector, '100');
        }
        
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

async function getBillDirectPDFLink(latestBill) {

    const onClickAttribute = await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, element => element?.getAttribute('onclick'));
    try {
        const match = onClickAttribute?.match(/MM_openBrWindow\('([^']+)'/);
        const path = match ? match[1] : null;
        return `${loginDetails.loginUrl}${path}`;
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error getting bill direct link!`, e);
    }
}

async function openPDFPage(page, account, billPDFLink) {
    try {
        await page.goto(billPDFLink);
    } catch (err) {
        if (!err.message.match(/ERR_ABORTED/)) {
            throw err;
        }
    }
}

main()
