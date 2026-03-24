require("dotenv").config()
const debug = require('debug')('ep-scraper:pugetsoundenergy');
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
    scraperId: 9,
    __requiresStealth: true,
    __customLoginWaitOptions: {timeout: 60 * 1000},
    // headless: false
}

let loginDetails = {
    loginUrl: 'https://www.pse.com/en/login',
    usernameSelector: '#Username',
    passwordSelector: '#Password',
    loginButtonSelector: '#signin-btn',
    loginSuccessSelector: '#AccountCard-MakePayment, #NoThanks',
    badCredentialsSelector: "#signinerrormessage",
    invalidFormDataEntered: '.errorMessage [id$="-error"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billRowsSelector: '#billing-history-table tbody tr',
    billDateColumnSelector: 'td:nth-child(2)',
    downloadBillAnchorSelector: "a.download-bill",
    billsPage: "https://www.pse.com/en/account-and-billing/bill-and-payment-history",
    accountsPage: "https://www.pse.com/en/account-and-billing/manage-account",
    accountsAPIPath: '/api/AccountSelector/GetSortedContractAccountJson',
    accountsSelectionUlSelector: '#user-info-data-table ul:nth-child(1)',
    onlyScrapeActiveAccounts: true
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const WEBSITE_REGEX = /pse\.com/i

async function clickNoThanksIfVisible(page) {
    const noThanksSelector = loginDetails.loginSuccessSelector.split(',')[1].trim();
    const concreteSuccessfulLoginSelector = loginDetails.loginSuccessSelector.split(',')[0].trim();
    const noThanksButton = await page.$(noThanksSelector)
    if (noThanksButton) {
        debug("clicking 'No Thanks'")
        try {
            if (noThanksButton) await noThanksButton.click()
        } catch (e) {
            debug("Error clicking no thanks:", e)
        }
    }
    await page.waitForSelector(concreteSuccessfulLoginSelector);
}

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(167, {dateThreshold: 30});

    for (const account of uniqueAccounts.filter(acc => WEBSITE_REGEX.test(acc.online_access_url))) {
        const baseError = {
            utility_company_scraper_id: 9,
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await clickNoThanksIfVisible(browserHelper.page);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, account.acct_nums);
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
    let accounts = await getAllAccounts(page);
    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    if (dashboardSelectors.onlyScrapeActiveAccounts) {
        debug(`[${loginDetails.online_access_username}]: onlyScrapeActiveAccounts is true, filtering out inactive accounts`);
        accounts = accounts.filter(account => account.Status === "Active");
        debug(`[${loginDetails.online_access_username}]: filtered accounts`, accounts.length, JSON.stringify(accounts));
    }

    console.log("Before filter:", accounts)
    accounts = accounts.filter(acc => acctNums.map(acctNum => acctNum.replace(/[^\d]/ig, "")).includes(acc.accountNumber ))
    console.log("After filter:", accounts)

    await Promise.all([
        await page.goto(dashboardSelectors.billsPage),
        page.waitForSelector('#billing-history-table')
    ])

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

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        // we have a single account
        if ((await page.$$(dashboardSelectors.accountsSelectionUlSelector)).length) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: selecting account`);
            await Promise.all([
                selectAccount(page, account),
                page.waitForNavigation({waitUntil: 'networkidle0', timeout: 60 * 1000})
            ])
        }
        await randomSleepDuration(debug, 7,10)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: getting latest bill`);

        const latestBill = await browserHelper.getElementByTextContent("Bill PDF", dashboardSelectors.billRowsSelector);


        if (!latestBill) {
            debug(`[${loginDetails.online_access_username}]: No bills found for account ${account.accountNumber}`);
            return;
        }

        const billDirectLink = await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, element => element?.href);
        if (!billDirectLink) {
            debug(`[${loginDetails.online_access_username}]: No billDirectLink found for account ${account.accountNumber}`);
            return;
        }
        console.log("Found bilLDirectLink:", billDirectLink)
        // const invoiceId = billDirectLink.split('/bill-history/')[1].split('&')[0];
        const billDateRaw = await latestBill.$eval(dashboardSelectors.billDateColumnSelector, el => el.innerText)
        const billDate = formatDateToYYYYMMDD(billDateRaw);

        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;
        const downloadedFileName = "DownloadPaymentHistoryFile.pdf";

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

        debug(`[${loginDetails.online_access_username}]: Started downloading bill : ${billFileName}`);
        await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, el => el.click());

        await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName, billFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);
        debug(`[${loginDetails.online_access_username}]: Finished downloading bill : ${billFileName}`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    const [, allAccounts] = await Promise.all([
        page.goto(dashboardSelectors.accountsPage),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsAPIPath) && response.request().method() === 'GET' && response.status() === 200)
    ]);

    const accounts = await allAccounts.json();

    return (accounts?.accountselector || []).map(account => {
        return {
            ...account,
            accountNumber: account.ContractAccountId
        }
    });
}

async function selectAccount(page, account) {

    await page.evaluate((accountNumber, accountsSelectionUlSelector) => {
        const accountElement = document.querySelector(accountsSelectionUlSelector);
        accountElement.id = accountNumber;
        accountElement.click();
    }, account.accountNumber, dashboardSelectors.accountsSelectionUlSelector)
}

main()
