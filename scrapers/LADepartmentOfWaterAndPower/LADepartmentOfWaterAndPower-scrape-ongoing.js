require("dotenv").config()
const debug = require('debug')('ep-scraper:ladepartmentofwaterandpower');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    filesExist
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9, // TODO update this
    defaultTimeout: 60 * 1000,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
}

const dashboardSelectors = {
    downloadBillAnchorSelector: '.af_commandImageLink',
    latestBillSelector: '.tableHorLine.af_panelGroupLayout',
    billDateSelector: '.af_commandImageLink_text',
    accountBillsUrl: 'https://myaccount.ladwp.com/ladwp/faces/BillHistory',
    accountSummarySelector: 'td .myAccountWidth.af_panelGroupLayout',
    billsNotificationsTabSelector: '[title="Bill & Notification History"]',
    accountItemSelector: '[title="Click here to view your account summary"] .af_commandImageLink_text',
    accountsListingRecaptchaSubmitSelector: '.af_commandImageLink [src*="images/ok.png"]',
    originalAccountNumberSelector: '.accountsummaryscanAccountnum',
}

let loginDetails = {
    loginUrl: 'https://myaccount.ladwp.com/ladwp/faces/AccountSummary',
    usernameSelector: 'input[name="userid"]',
    passwordSelector: 'input[name="password"]',
    loginButtonSelector: 'input[title="Click here to log in"]',
    loginSuccessSelector: ['a[title="Account Summary"]', dashboardSelectors.billsNotificationsTabSelector].join(),
    badCredentialsSelector: 'td div[style*="color: #f00"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts, acctNums} = await getAccounts(452);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9, // TODO update this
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

    const rateLimited = await browserHelper.getElementByTextContent("has reached too many sessions.", 'td td td td')
    if (rateLimited) {
        await browserHelper.debugCurrentPage("rateLimited")
        const text = await page.evaluate(el => el.textContent?.trim(), rateLimited);
        debug(`[${loginDetails.online_access_username}]: rate limited!`, text);
        return;
    }

    if (await page.$(dashboardSelectors.accountsListingRecaptchaSubmitSelector)) {
        debug(`[${loginDetails.online_access_username}]: new recaptcha found! Solving...`);
        await page.solveRecaptchas();
        await page.click(dashboardSelectors.accountsListingRecaptchaSubmitSelector);
    }

    await page.waitForSelector(dashboardSelectors.accountItemSelector);

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);

    const accounts = await getAllAccounts(page);

    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {

        const account = accounts[i];

        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${JSON.stringify(account)}`);

        await scrapeAccount(page, account);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${JSON.stringify(account)}`);

        await randomSleepDuration(debug, 5, 6);

    }

}

async function scrapeAccount(page, account) {

    try {

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: getting latest bill`);

        await openAccountBillsNotificationsPage(page, account);

        const latestBill = await page.$(dashboardSelectors.latestBillSelector)

        if (!latestBill) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: No bills found`);
            return;
        }

        const billDateRaw = await latestBill.$eval(dashboardSelectors.billDateSelector, el => el.innerText.trim());

        const billDate = formatDateToYYYYMMDD(billDateRaw);

        const billFileName = `${vendor}_${account.originalAccountNumber || account.accountNumber}_${billDate}.pdf`;
        const downloadedFileName = `${billDateRaw}.pdf`;

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Started downloading bill : ${billFileName}`);
        try {
            await filesExist(browserHelper.__downloadPath, [billFileName]);
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Finished downloading bill (already exists!) : ${billFileName}`);
            return;
        } catch (e) {

        }
        await downloadedBill(account, latestBill, downloadedFileName);

        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Finished downloading bill : ${billFileName}`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    return page.evaluate((selector) => {
        const accountsList = Array.from(document.querySelectorAll(selector));
        return accountsList.map((account) => {
            return {
                accountNumber: account.innerText.trim(),
            }
        });
    }, dashboardSelectors.accountItemSelector)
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

async function openAccountBillsNotificationsPage(page, account) {

    // open accounts list and select account having accountNumber
    const selectedAccountSelector = `select[title="${account.accountNumber}"]`;
    const maxAttempts = 10;
    let attempts_ = 0;

    while (attempts_ < maxAttempts && !(await page.$(dashboardSelectors.accountSummarySelector))) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Account Bill page`, attempts_ + 1);
        attempts_++
        try {
            await page.goto(loginDetails.loginUrl, {waitUntil: 'load'});
            await page.waitForSelector(dashboardSelectors.accountItemSelector);
            await randomSleepDuration(debug, 2, 3)
            const element = await browserHelper.getElementByTextContent(account.accountNumber, dashboardSelectors.accountItemSelector)
            await element.click();
            await randomSleepDuration(debug, 1, 2)
            await page.waitForSelector(selectedAccountSelector);
            const originalAccountNumber = await page.$eval(dashboardSelectors.originalAccountNumberSelector, el => el.textContent?.trim());
            if (account.accountNumber !== originalAccountNumber) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: FYI, Account number [${originalAccountNumber}] was renamed to [${account.accountNumber}] by the user!`);
                account.originalAccountNumber = originalAccountNumber;
            }
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: 'Account Summary page loaded`);
        } catch (e) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error loading Account Summary page`, e.message);
        }
    }
    await page.waitForSelector(selectedAccountSelector);

    // open bills notifications page (account is already selected)
    let attempts = 0;
    while (attempts < maxAttempts && !page.url().includes(dashboardSelectors.accountBillsUrl)) {
        attempts++;
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Bill & Notification History page`, attempts + 1);
        try {
            await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.billsNotificationsTabSelector);
        } catch (e) {
            await randomSleepDuration(debug, 1, 2)
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Bill & Notification History page button clicked`);
            if (e.message.includes('(DOM.describeNode): Cannot find context with specified id')) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Cannot find context with specified id caught!, Retrying..`, attempts + 1);
                await page.goto(dashboardSelectors.accountBillsUrl);
                await page.waitForSelector(dashboardSelectors.billsNotificationsTabSelector)
            } else {
                throw e;
            }
        }
        await randomSleepDuration(debug, 1, 2)
    }

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Bill & Notification History page loaded!`);
}

async function downloadedBill(account, latestBill, downloadedFileName) {

    const downloadAttemptsMaxLimit = 5;
    let attempts = 0;

    while (attempts++ < downloadAttemptsMaxLimit) {
        await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, el => el.click());
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Downloading bill attempt ${attempts + 1}`);
        try {
            await randomSleepDuration(debug, 5, 5);
            await filesExist(browserHelper.__downloadPath, [downloadedFileName]);
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: file downloaded successfully`);
            break;
        } catch (e) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: file still to be downloaded...`);
        }
    }
    await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName], null, 30000);
}

main()
