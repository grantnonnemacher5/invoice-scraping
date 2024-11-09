require("dotenv").config()
const debug = require('debug')('ep-scraper:pseglongisland');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    getAccounts, ensureFileIsSavedWithCorrectName, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __customLoginWaitOptions: {waitUntil: 'networkidle2'},
    __requiresRecaptchaSolver: true,
    scraperId: 17 //TODO update this
}

let loginDetails = {
    loginUrl: 'https://www.psegliny.com',
    usernameSelector: 'input[name="username"]',
    passwordSelector: 'input[name="password"]',
    loginButtonSelector: 'button#loginBtn',
    loginSuccessSelector: 'a[href*="user/logout"]',
    badCredentialsSelector: '.error-msg .row',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountsSelectionPage: 'https://myaccount.psegliny.com/dashboards/multiple-account-dashboard',
    accountRowSelector: 'a[id^="lnkgoToAcc"]',
    loadMoreAccountsSelector: '#dvMultipleAccPage',
    lastBillDate: 'p.billDate',
    lastBillDownloadLink: 'a.download-bill-btn',
    downloadedFileName: 'PSEGLI Bill.pdf'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts} = await getAccounts(756);
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17, //TODO update this
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account) {

    try {
        debug(`[${loginDetails.online_access_username}] Going to accounts selection page if not loaded..`);
        await page.goto(dashboardSelectors.accountsSelectionPage, {timeout: 5000}); // short timeout as we're waiting for selectors in getAccountsList() anyway
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }

    let accounts = await getAccountsList(page, account);

    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        await randomSleepDuration(debug)
        await scrapeAccount(page, accounts[i]);
    }
}

async function scrapeAccount(page, account) {

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Scraping account...`);
    try {

        await selectAccount(page, account);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account page loaded...`);

        const billDateRaw = await page.$eval(dashboardSelectors.lastBillDate, element => element?.innerText.trim().split('-')[1].trim());
        if (!billDateRaw) {
            return debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found...`);
        }

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Found first bill...`);
        const billDate = formatDateToYYYYMMDD(billDateRaw);
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;

        await page.evaluate((lastBillDownloadLink) => {
            document.querySelector(lastBillDownloadLink).removeAttribute('target');

        }, dashboardSelectors.lastBillDownloadLink);

        await page.click(dashboardSelectors.lastBillDownloadLink);

        await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName]);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] renaming file`, dashboardSelectors.downloadedFileName, 'to', billFileName);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedFileName);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Bill downloaded...`, billFileName);

    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error scraping account...`, err);
    }
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
}

async function selectAccount(page, account) {

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] selecting account... #1`);
    if (!page.url().includes(dashboardSelectors.accountsSelectionPage)) {
        try {
            await page.goto(dashboardSelectors.accountsSelectionPage, {waitUntil: 'networkidle2'})
        } catch (err) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error loading accounts page...`, err);
        }
    }
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] accounts page loaded..`);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Selecting account... RedirectToSelectedAccount`);

    await Promise.all([
        page.waitForNavigation({waitUntil: 'networkidle2'}),
        page.evaluate((accountNumber) => {
            RedirectToSelectedAccount(accountNumber)
        }, account.accountNumber)
    ]);
    try {
        await page.waitForSelector(dashboardSelectors.lastBillDate, {timeout: 15000});
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] looks like bills block does not exist!...`);
    }
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account selected...`);
}

async function getAccountsList(page) {
    debug(`[${loginDetails.online_access_username}] Getting accounts list..`);
    try {
        await page.waitForSelector(dashboardSelectors.accountRowSelector);
    } catch (e) {
        debug(`[${loginDetails.online_access_username}] No accounts found..`);
        return [];
    }
    return await page.evaluate(async (loadMoreAccountsSelector, accountRowSelector) => {

        const uniqueByAccountNumber = (arr) => {
            return Array.from(new Map(arr.map(item => [item.accountNumber, item])).values());
        };

        while ($(loadMoreAccountsSelector).is(':visible')) {
            console.log('loading more accounts..');
            UpdatePageData();
            await new Promise(resolve => setTimeout(resolve, 2000));
        }

        const accounts = [];

        $(accountRowSelector).each(function () {
            accounts.push({
                accountNumber: $(this).attr('onclick').match(/RedirectToSelectedAccount\('(\d+)'\)/)[1],
                customerId: $(this).attr('class').match(/btnGoToAccount_(\d+)/)[1]
            });
        });

        return uniqueByAccountNumber(accounts);

    }, dashboardSelectors.loadMoreAccountsSelector, dashboardSelectors.accountRowSelector);
}

async function overrideSubmitFormPromise(loginButtonSelector) {

    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving recaptcha... #1");
        await this.page.solveRecaptchas();
        this.__debug("Solving recaptcha... #1 OK");
    }
    try {
        await randomSleepDuration(debug, 5, 6)
        await Promise.all([
            this.elementClickUsingEvaluate(loginButtonSelector),
            this.page.waitForNavigation({timeout: 15000})
        ])
    } catch (e) {
        if (e.message.includes('Navigation timeout')) { // sometimes recaptcha is triggered again
            await randomSleepDuration(debug, 4, 5);

            if (this.__isRecaptchaSolverEnabled) {
                this.__debug("Solving recaptcha... #2");
                await this.page.solveRecaptchas();
                this.__debug("Solving recaptcha... #2 OK");
            }

            await Promise.all([
                this.elementClickUsingEvaluate(loginButtonSelector),
                this.page.waitForNavigation({waitUntil: 'networkidle2'})
            ])
        }
        throw e
    }
}

main()
