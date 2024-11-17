require("dotenv").config()
const debug = require('debug')('ep-scraper:paymentservicenetwork');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getFileNameMatchingRegex,
    deleteFilesWithoutPrefix,
    getAccounts,
    ensureFileIsSavedWithCorrectName
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9, // TODO update this
    __clickUsingEvaluate: true
}

let loginDetails = {
    loginUrl: 'https://www.paymentservicenetwork.com/Login.aspx',
    usernameSelector: '[title="Email Address"]',
    passwordSelector: '[title="Password"]',
    loginButtonSelector: 'a[id*="Login"]',
    invalidFormDataEntered: '.ValidationErrorLogin',
    loginSuccessSelector: 'div[id*="pnlDetails"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountsPage: "https://www.paymentservicenetwork.com/MyProfile/StatementHistory.aspx",
    accountItemSelector: '.rddlList li',
    accountItemSelectedSelector: '.rddlItemSelected',
    billsBlockSelector: '.rgMasterTable',
    lastBillSelector: 'tr[id*="radBillHistory"]',
    accountsDropdownSelector: '.RadDropDownList_Bootstrap',
    downloadedFileRegex: new RegExp(/^OnlineStatement_.*\.pdf$/),
    downloadBillAnchorSelector: 'a[id*="statementButton"]',
    useDueDateAsBillDate: false
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(1465);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9, // TODO update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            const page = await browserHelper.getPage();
            await inspectPageForBadLoginCreds(page);
            browserHelper.screenshotDisabled = true;
            await browserHelper.logIn(loginDetails);
            browserHelper.screenshotDisabled = false;
            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            if (!(err.toString().includes("Bad credentials"))) {
                await savePuppeteerError(baseError, err);
            }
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

        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${accounts[i]}`);

        const account = accounts[i];

        await scrapeAccount(page, account);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${accounts[i]}`);
        await randomSleepDuration(debug, 5, 10);
    }

}

async function scrapeAccount(page, account) {

    try {

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        debug(`[${loginDetails.online_access_username}][${account}]: getting latest bill`);

        await selectAccount(page, account);

        const lastBillDateElement = await browserHelper.getElementByTextContent('_sendBill.txt', `${dashboardSelectors.lastBillSelector} td`);
        let lastBillDate = await page.evaluate(lastBillDateElement => lastBillDateElement.textContent?.split('_')[1], lastBillDateElement);
        lastBillDate = transformDate(lastBillDate);
        // for now there's a date which is very close to the bill date. If we want to use due date instead of bill date, we can enable useDueDateAsBillDate flag
        if (dashboardSelectors.useDueDateAsBillDate) {
            lastBillDate = await page.$eval('[data-title="Due Date:"]', el => el.textContent.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2"));
        }
        const lastBillDownloadElement = await page.$(dashboardSelectors.downloadBillAnchorSelector);

        debug(`[${loginDetails.online_access_username}][${account}]: Found lastBillDate`, lastBillDate);

        let [, downloadedFileName] = await Promise.all([
            lastBillDownloadElement.click(),
            getDownloadedFileName()
        ])
        // trying again if the download fails
        if (!downloadedFileName) {
            [, downloadedFileName] = await Promise.all([
                lastBillDownloadElement.click(),
                getDownloadedFileName()
            ])
        }

        if (!downloadedFileName) {
            return debug(`[${loginDetails.online_access_username}][${account}]: No bill was downloaded`);
        }
        const billNumber = getBillNumberFromDownloadedFilename(downloadedFileName);
        debug(`[${loginDetails.online_access_username}][${account}]: Found billNumber`, billNumber);
        const targetFileName = `${vendor}_${account}_${lastBillDate}${billNumber}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account}]: targetFileName`, targetFileName);
        debug(`[${loginDetails.online_access_username}][${account}]: renaming file ${downloadedFileName} to ${targetFileName}`);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, downloadedFileName);
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
        debug(`[${loginDetails.online_access_username}][${account}]: Finished scraping account`);
    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account}]: Error scraping account`, err);
    }
}

async function getDownloadedFileName() {
    let downloadedFileName;
    const maxWait = 60;
    let wait = 0;
    while (wait < maxWait) {
        downloadedFileName = await getFileNameMatchingRegex(browserHelper.__downloadPath, dashboardSelectors.downloadedFileRegex);
        if (downloadedFileName) {
            break;
        }
        wait++;
        await randomSleepDuration(debug, 1, 2)
    }
    return downloadedFileName;
}

function getBillNumberFromDownloadedFilename(downloadedFileName, account) {
    let billNumber = '';
    try {
        // try to parse bill number from the fileName
        const match = downloadedFileName.match(/.*_(\w+)\.pdf$/);
        if (match) {
            billNumber = '_' + match[1];
        }
    } catch (e) {
        debug(`[${loginDetails.online_access_username}][${account}]: Error parsing bill number from downloaded file name`, e);
    }

    return billNumber;
}

function transformDate(date) {
    const year = 2000 + parseInt(date.slice(4, 6));
    const month = date.slice(0, 2);
    const day = date.slice(2, 4);
    return `${year}${month}${day}`;
}

async function getAllAccounts(page) {
    await Promise.all([
        page.goto(dashboardSelectors.accountsPage),
        page.waitForSelector(dashboardSelectors.billsBlockSelector)
    ]);

    return await page.evaluate((accountItemSelector) => {
        const items = Array.from(document.querySelectorAll(accountItemSelector));
        return items.map(item => {
            return item.innerText.split('(ID: ')[1].replace(')', '').replace('(Primary)', '').trim()
        });
    }, dashboardSelectors.accountItemSelector)
}

async function selectAccount(page, account) {

    if (await browserHelper.getElementByTextContent(account, dashboardSelectors.accountItemSelector + dashboardSelectors.accountItemSelectedSelector)) {
        return debug(`[${loginDetails.online_access_username}][${account}]: account already selected`);
    }

    await page.click(dashboardSelectors.accountsDropdownSelector);
    await randomSleepDuration(debug, 0.5, 0.5)

    const accountToSelect = await browserHelper.getElementByTextContent(account, dashboardSelectors.accountItemSelector);

    debug(`[${loginDetails.online_access_username}][${account}]: target account found, selecting...`);
    await Promise.all([
        accountToSelect.click(),
        page.waitForNavigation()
    ])

    debug(`[${loginDetails.online_access_username}][${account}]: waiting for selection to apply...`);
    while (!(await browserHelper.getElementByTextContent(account, dashboardSelectors.accountItemSelector + dashboardSelectors.accountItemSelectedSelector))) {
        await randomSleepDuration(debug, 0.1, 0.2)
    }

    debug(`[${loginDetails.online_access_username}][${account}]: account selected successfully`);
}

async function inspectPageForBadLoginCreds(page) {
    page.on('response', async (response) => {
        try {
            const method = response.request().method();
            if (response.url().includes('paymentservicenetwork.com/Login.aspx') && method === "POST") {
                const text = await response.text();
                if (text.includes('Invalid login information')) {
                    page.loginFailedError = "Invalid login information. Please confirm your email address and password and try again.";
                }
            }
        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: Ignoring network error`);
        }
    })

}

main()
