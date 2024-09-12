require("dotenv").config()
const debug = require('debug')('ep-scraper:nicorgas');
const { arrayUniq } = require("../../helpers/arrayHelpers");
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    defaultTimeout: 60 * 1000,
    __clickUsingEvaluate: true,
    filterAccounts: false,
    scraperId: 7, //TODO: Update this
}

let loginDetails = {
    loginUrl: 'https://customerportal.southerncompany.com/User/Login?LDC=7',
    usernameSelector: 'input[id*="username"]',
    passwordSelector: 'input[id*="inputPassword"]',
    loginButtonSelector: 'input[id*="loginbtn"]',
    loginSuccessSelector: 'a[href="/User/Logout"]',
    badCredentialsSelector: "#errorMessage",
    invalidFormDataEntered: "#errorMessage",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    viewBillSelector: 'a[href*="/Billing/ViewBill?"]',
    accountsListLink: 'https://customerportal.southerncompany.com/Account/AccountList',
    goBackToAccountsSummarySelector: '[name="Action::NavigateToAccountSummary"]',
    accountListItemSelector: 'td a[href*="NavigateToAccountSummary?accntId"]',
    accountSummary: 'li a[href="/Account/AccountList"]',
    billDetailsApiPath: '/Billing/ViewBill?',
    downloadedFileName: "ViewBill.pdf"
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(73);
    debug("acctNums", JSON.stringify(acctNums));

    for (let account of uniqueAccounts.filter(ua => /nicorgas/.test(ua.online_access_url))) {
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
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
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

    const accounts = await getAccountsToScrape(page, acctNums);

    for (let account of accounts) {
        try {
            await scrapeAccount(page, account);
        } catch (err) {
            debug(`[${account.accountNumber}]: Error scraping account`, err);
        }
    }
}

async function getAccountsToScrape(page, acctNums) {

    debug(`[${loginDetails.online_access_username}]: opening accounts list page`);
    await randomSleepDuration(debug, 2, 3)

    await page.goto(dashboardSelectors.accountsListLink);
    await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
    
    debug(`[${loginDetails.online_access_username}] accounts list page loaded`);
    let accountRows = []
    
    async function fetchAccountRows(page, accountRowSelector, accountsListLink, startPage = 1, endPage = 5) {
        let accountRows = [];
        for (let i = startPage; i <= endPage; i++) {
            if (i > 1) {
                await page.goto(`${accountsListLink}?page=${i}`);
                await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
            }
            const pageAccountRows = await page.evaluate((selector) => {
                return Array.from(document.querySelectorAll(selector)).map(row => ({
                    accountHref: row.href,
                    accountNumber: row.innerText.trim()
                }));
            }, accountRowSelector);
            accountRows.push(...pageAccountRows);
        }
        return accountRows;
    }

    let accounts = await fetchAccountRows(page, dashboardSelectors.accountListItemSelector, dashboardSelectors.accountsListLink);

    accounts = arrayUniq(accounts, ["accountHref"])


    debug(`[${loginDetails.online_access_username}]: ${accounts.length} accounts`, JSON.stringify(accounts));

    // eventually filter by accountsNumbers
    if (customPuppeteerLaunchOptions.filterAccounts) {
        accounts = accounts.filter(account => acctNums.includes(account.accountNumber));
        debug(`[${loginDetails.online_access_username}]: filtered accounts`, JSON.stringify(accounts));
    }

    return accounts;
}

async function scrapeAccount(page, account) {

    debug(`[${account.accountNumber}]: start Scrape account`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    await randomSleepDuration(debug, 2, 3)

    // opening the account page
    debug(`[${account.accountNumber}]: opening account page`);
    await page.goto(account.accountHref);
    await page.waitForSelector(dashboardSelectors.accountSummary);
    const billLink = await page.evaluate((billLinkSelector) => {
        return document.querySelector(billLinkSelector)?.href;
    }, dashboardSelectors.viewBillSelector);

    if (!billLink) {
        debug(`[${account.accountNumber}]: no bill found`);
        return;
    }

    debug("billLink", billLink);
    const billDetails = extractBillDetailsFromLink(billLink, account.accountNumber);

    // bill information
    const billDate = billDetails.BillDate?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2");
    const billId = billDetails.BillId;
    const accountNumber = account.accountNumber;
    const targetFileName = `${vendor}_${accountNumber}_${billDate || 'InvoiceDateNotFound'}${billId ? '_' + billId : ''}.pdf`;
    debug(`[${account.accountNumber}]: billDate: ${billDate}, billId: ${billId}, accountNumber: ${accountNumber}, targetFileName: ${targetFileName}`);
    await randomSleepDuration(debug, 2, 3)
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: downloading the bill`);
    // download the bill
    await Promise.all([
        page.click(dashboardSelectors.viewBillSelector),
        waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName])
    ])

    // ensure the file is saved with the correct name
    debug(`[${account.accountNumber}]: ensure the file is saved with the correct name`);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, dashboardSelectors.downloadedFileName);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: end Scrape account`);
}

extractBillDetailsFromLink = (billLink, accountNumber) => {
    debug(`[${accountNumber}]: extractBillDetailsFromLink`, billLink);
    let billDetails = billLink.replace("/ViewBill?", "&").split('&').reduce((acc, param) => {
        const [key, value] = param.split('=');
        acc[key] = value;
        return acc;
    }, {});
    debug(`[${accountNumber}]: billDetails`, JSON.stringify(billDetails));
    return billDetails;
}

main()
