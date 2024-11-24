require("dotenv").config()
const debug = require('debug')('ep-scraper:cityoffargo');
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
    scraperId: 9, // TODO update this
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
}

let loginDetails = {
    loginUrl: 'https://myfargo.epayub.com/Account/Login',
    usernameSelector: '#Username',
    passwordSelector: '#Password',
    loginButtonSelector: '#btn-login',
    loginSuccessSelector: '#pay-widget',
    badCredentialsSelector: ".validation-summary-errors.text-danger li",
    invalidFormDataEntered: '.text-danger.field-validation-error span',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountSelectOption: 'select.account-dropdown option',
    accountSelectBlock: 'select.account-dropdown',
    accountsHistoryPage: "https://myfargo.epayub.com/AccountHistory",
    accountHistoryPagPattern: 'https://myfargo.epayub.com/AccountHistory/?id=---ACCOUNT_ID---&CurrentCustomerLocationID=---DATA-CUSTOMER-LOCATION-ID---&startDate=---STARTDATE---&endDate=---ENDDATE--',
    billsTableSelector: '#account-history-table',
    lastBillSelector: 'tr:has([href*="/Documents/Bill?"])',
    downloadBillAnchorSelector: 'a[href*="/Documents/Bill?"]',
    downloadedBillPattern: 'Statement_---STATEMENT_ID---.pdf',
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts, acctNums} = await getAccounts(1366);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9,// TODO update this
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

async function scrapeGlobalAccount(page, loginDetails) {

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);
    let accounts = await getAllAccounts(page);
    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {

        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);

        await scrapeAccount(page, accounts[i]);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);
        await randomSleepDuration(debug, 5, 10);
    }

}

async function scrapeAccount(page, account) {

    try {

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        const {fromDate, toDate} = getFromToDates();

        const accountUrl = dashboardSelectors.accountHistoryPagPattern
            .replace('---ACCOUNT_ID---', account.id)
            .replace('---DATA-CUSTOMER-LOCATION-ID---', account.dataCustomerLocationId)
            .replace('---STARTDATE---', fromDate)
            .replace('---ENDDATE--', toDate)

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: going to account page ${accountUrl}`);

        try {
            await page.goto(accountUrl, {waitUntil: 'networkidle2'});
        } catch (err) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: ignoring loading error`);
        }
        await page.waitForSelector(dashboardSelectors.billsTableSelector, {timeout: 5000});

        const latestBill = await page.$(dashboardSelectors.lastBillSelector);
        if (!latestBill) {
            return debug(`[${loginDetails.online_access_username}]: No bills found for account ${account.accountNumber}`);
        }
        const billDateRaw = await latestBill.$eval('td:nth-child(2)', el => el.innerText);
        const invoiceId = await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, el => el.href.split('statementId=')[1].split('&')[0]);
        console.log('invoiceId', invoiceId, 'billDateRaw', billDateRaw)
        const downloadBillAnchor = await latestBill.$(dashboardSelectors.downloadBillAnchorSelector);
        const billDate = formatDateToYYYYMMDD(billDateRaw);

        await downloadBillAnchor.evaluate(element => {
            element.removeAttribute('target');
        });

        const billFileName = `${vendor}_${account.accountNumber}_${billDate}_${invoiceId}.pdf`;


        debug(`[${loginDetails.online_access_username}]: Started downloading bill : ${billFileName}`);
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.downloadBillAnchorSelector)

        const downloadedFileName = dashboardSelectors.downloadedBillPattern.replace('---STATEMENT_ID---', invoiceId);
        await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);
        debug(`[${loginDetails.online_access_username}]: Finished downloading bill : ${billFileName}`);


    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

}

function getFromToDates(yearsBack = 0) {
    const now = new Date();
    const currentYear = now.getFullYear() - yearsBack;
    const toDate = '12/31/' + currentYear;
    const fromDate = '1/1/' + (currentYear - 5); // 5 years interval
    return {fromDate, toDate};
}

async function getAllAccounts(page) {
    await Promise.all([
        page.goto(dashboardSelectors.accountsHistoryPage),
        page.waitForSelector(dashboardSelectors.accountSelectBlock, {timeout: 10000})
    ]);

    return page.evaluate((selector) => {
        const accountsList = Array.from(document.querySelectorAll(selector));
        return accountsList.map(option => ({
            "dataCustomerLocationId": option.getAttribute('data-customer-location-id').trim(),
            "accountNumber": option.getAttribute('data-short-text').trim(),
            "id": option.value.trim()
        }));
    }, dashboardSelectors.accountSelectOption)

}

async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving recaptcha...");
        await this.page.solveRecaptchas();
        this.__debug("Solving recaptcha... OK");
    }
    await Promise.all([
        this.page.waitForNavigation({waitUntil: 'networkidle0'}),
        this.elementClickUsingEvaluate(loginButtonSelector)
    ]);
}

main()
