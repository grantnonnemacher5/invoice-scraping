require("dotenv").config()
const debug = require('debug')('ep-scraper:fpl');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const company = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __requireStealth: true,
    args: ['--start-maximized'],
    __clickUsingEvaluate: true,
    defaultTimeout: 120 * 1000,
    // headless: false
}

let loginDetails = {
    loginUrl: "https://www.fpl.com/my-account/login.html?redirectTo=/fpl-app/my-account/account-summary/summary?cid=aliaslogin",
    usernameSelector: "#emailOrUserId",
    passwordSelector: "#pwd",
    loginButtonSelector: "#loginButton",
    loginSuccessSelector: "body, #nav-bar-logout, div.accounts-info, .accounts-sort, div.accounts-header, .accounts-tools .views, [data-enable='nav-account-links-blocks']",
    badCredentialsSelector: ".v-alert--outline.error--text span",
    invalidFormDataEntered: '.label.error--text',
    utility_company_scraper_id: 10, // TODO update
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    paginationNextPageEnabledSElector: '.pageDijitItemNext.pageDijitItemEnabled',
    accountItemSelector: '.nav-account-link:not(.merger-nav-account-link)',
    accountNumberSelector: '.nav-account-link:not(.merger-nav-account-link) .account-number',
    accountStatusSelector: '.nav-account-link:not(.merger-nav-account-link) .account-status',
    goToAccountSummarySelector: '.nav-account-link:not(.merger-nav-account-link) a[href="#accountSummary"]',
    viewBillSelector: '#viewBill',
    downloadBillSelector:'#core_view_form_Button_2',
    downloadedPDFSelector: 'a.download-pdf-link',
    downloadedPDFInitialName: "Document.pdf",
    fplDashboardLink: "https://www.fpl.com/content/fplgp/us/en/my-account/account-history.html?icid=HCTL05",
    accountsSelectionPageLink: "https://www.fpl.com/my-account/account-landing.html",
    multiDashboardLink: "https://www.fpl.com/my-account/multi-dashboard.html",
    accountsSelectionPagePartialLink: '/my-account/account-landing.html',
    billIsBeingDownloadedApiPath: '/document-api/resources/',
    accountSummaryLoadedApiPath: '/bill-history?',
    accountsApiPath: '/cs/customer/v1/resources/account',
    // maxAccountsFromEachPage: 4, // For dev purposes
    // maxPageToScrape: 3, // For dev purposes
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(company);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts, acctNums} = await getAccounts(64, {dateThreshold: 28});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 10, // TODO update
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await browserHelper.logIn(loginDetails);
            debug("Logged in")
            await randomSleepDuration(debug, 3,5)
            await scrapeGlobalAccount(browserHelper.page, account, acctNums);
        } catch (err) {
            debug("Error scrapping account: ", err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account, acctNums) {

    debug(`[${loginDetails.online_access_username}]: Scrape global account`);
    // FPL region

    for (let acctNum of account.acct_nums) {
        try {

            debug(`[${loginDetails.online_access_username}]: Scraping ${acctNum}`) 
            await goToFplDashboard(page);
            await enterAccountNumberAndClick(page, acctNum)
        } catch(e) {
            console.log(`Error scraping ${acctNum}`)
        }

    }
}

async function scrapePageAccounts(page, index = 1) {

    debug(`[${loginDetails.online_access_username}]: Scrape page ${index} accounts`);
    await goToAccountSelectionPageUntilItsProperlyDisplayed(page);

    const accountsLength = await page.$$eval(dashboardSelectors.accountItemSelector, el => el.length);
    debug(`[${loginDetails.online_access_username}]: Found ${accountsLength} accounts`);

    for (let i = 0; i < accountsLength; i++) {
        debug(`[${loginDetails.online_access_username}]: Scrape account ${i + 1}/${accountsLength} from page ${index} | start`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, company);
        await goToAccountSelectionPageUntilItsProperlyDisplayed(page);

        try {
            debug("Starting try block")
            const accountItemSelector = 'ul li:nth-child(' + (i + 1) + ') ';
            await page.waitForSelector(accountItemSelector);

            const accountNumber = await page.$eval(accountItemSelector + dashboardSelectors.accountNumberSelector, el => el.innerText.trim());
            const status = await page.$eval(accountItemSelector + dashboardSelectors.accountStatusSelector, el => el.innerText.trim());
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | ${status} | start`);

            const JSONResponse = await retryClickOnAccountSummaryAndGetBill(page, accountNumber, accountItemSelector);

            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} opened account summary page`);

            if (!(JSONResponse.data?.count)) {
                debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} has no recent bills`);
                debug(`[${loginDetails.online_access_username}]: Scrape account ${i + 1}/${accountsLength} from page ${index} | done`);
                continue
            }

            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} has recent bills`);
            await page.waitForSelector(dashboardSelectors.viewBillSelector, {timeout: 60000});

            await Promise.all([
                browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillSelector),
                page.waitForSelector(dashboardSelectors.downloadBillSelector, {timeout: 120000})
            ]);

            await deleteFilesWithoutPrefix(browserHelper.__downloadPath, company);

            const [, response] = await Promise.all([
                browserHelper.elementClickUsingEvaluate(dashboardSelectors.downloadBillSelector),
                page.waitForResponse(response => response.url().includes(dashboardSelectors.billIsBeingDownloadedApiPath) && response.status() === 200)
            ]);
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill is being downloaded`);

            await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedPDFInitialName]);
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill downloaded`);
            const json = await response.json();
            const billDate = json.data.billDate;
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill date: ${billDate}`);
            const billFileName = `${company}_${accountNumber}_${billDate}.pdf`;
            await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedPDFInitialName);
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill ${billFileName} saved`);
            await randomSleepDuration(debug, 5, 6);
            await browserHelper.closeAboutBlankPages();

        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: Error scraping account`, e);
        }
        debug(`[${loginDetails.online_access_username}]: Scrape account ${i + 1}/${accountsLength} from page ${index} | done`);
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, company);
    // go to select another account screen as final step
    await goToAccountSelectionPageUntilItsProperlyDisplayed(page);
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    debug("Hi in overrideSubmitFormPromise")

    await this.page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});

    await Promise.all(
        [
            this.page.click(loginButtonSelector),
            this.page.waitForNavigation({waitUntil: 'networkidle2'})
        ]);

    if (this.page.url().includes(dashboardSelectors.accountsSelectionPagePartialLink)) {
        debug(`[${loginDetails.online_access_username}]: We're logged in and on the account selection page start`);
        // await reloadUntilPageProperlyDisplayed(this.page, dashboardSelectors.accountItemSelector);
        debug(`[${loginDetails.online_access_username}]: We're logged in and on the account selection page end`);
    }
}

async function goToAccountSelectionPageUntilItsProperlyDisplayed(page) {
    if (!(page.url().includes(dashboardSelectors.accountsSelectionPagePartialLink))) {
        await page.goto(dashboardSelectors.accountsSelectionPageLink);
    }
    debug(`[${loginDetails.online_access_username}]: goToAccountSelectionPageUntilItsProperlyDisplayed start`);
    await reloadUntilPageProperlyDisplayed(page, dashboardSelectors.accountItemSelector);
    debug(`[${loginDetails.online_access_username}]: goToAccountSelectionPageUntilItsProperlyDisplayed done`);
}

async function goToNextPage(page, pageIndex) {
    debug(`[${loginDetails.online_access_username}]: goToNextPage ${pageIndex} start`);
    await Promise.all([
        page.click(dashboardSelectors.paginationNextPageEnabledSElector),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsApiPath) && response.status() === 200, {timeout: 30000})
    ]);
    debug(`[${loginDetails.online_access_username}]: goToNextPage ${pageIndex} done`);
}

async function goToFplDashboard(page) {
    debug(`[${loginDetails.online_access_username}]: goToFplDashboard`);
    // await page.goto(dashboardSelectors.fplDashboardLink);
    await randomSleepDuration(debug, 5, 10)
    console.log("Going to multiDashboard")
    await page.goto(dashboardSelectors.multiDashboardLink);
    await randomSleepDuration(debug, 5, 10)
    debug(`[${loginDetails.online_access_username}]: goToFplDashboard done`);
}

async function enterAccountNumberAndClick(page, accountNumber) {
    const searchBoxSelector = "input[name='smartSearchField']"
    await page.type(searchBoxSelector, accountNumber.replace("-", ""));
    await randomSleepDuration(debug, 3, 5)
    const accountNumberLink = "a.account-number-link"
    browserHelper.elementClickUsingEvaluate(accountNumberLink)
    await randomSleepDuration(debug, 10,15)
    
    const viewBillSelector = ".q-btn.q-btn-item.non-selectable.no-outline.q-btn--outline.q-btn--rectangle.text-primary.q-btn--actionable.q-focusable.q-hoverable.nee-fpl-btn-lg.u-mb-md"
    browserHelper.elementClickUsingEvaluate(viewBillSelector)
    await randomSleepDuration(debug, 10,15)
    const downloadLinkSelector = ".downloadBill button"
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, company);

    const [, response] = await Promise.all([
        browserHelper.elementClickUsingEvaluate(downloadLinkSelector),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.billIsBeingDownloadedApiPath) && response.status() === 200)
    ]);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill is being downloaded`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedPDFInitialName]);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill downloaded`);
    const json = await response.json();
    const billDate = json.data.billDate;
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill date: ${billDate}`);
    const billFileName = `${company}_${accountNumber}_${billDate}.pdf`;
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedPDFInitialName);
    debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | bill ${billFileName} saved`);

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, company);
    await browserHelper.closeAboutBlankPages();


}

async function reloadUntilPageProperlyDisplayed(page, selector) {
    let maxRetries = 5;
    while (maxRetries--) {
        try {
            debug(`[${loginDetails.online_access_username}]: Waiting for page to be properly displayed`);
            await page.waitForSelector(selector, {timeout: 60000});
            debug(`[${loginDetails.online_access_username}]: Page properly displayed`);
            break;
        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: Page not properly displayed. Retrying...`);
            await page.reload({waitUntil: 'networkidle2'});
        }
    }
}

async function retryClickOnAccountSummaryAndGetBill(page, accountNumber, accountItemSelector) {
    let maxRetries = 5;
    while (maxRetries--) {
        try {
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | retryClickOnAccountSummaryAndGetBill start`);
            const [, response___] = await Promise.all([
                browserHelper.elementClickUsingEvaluate(accountItemSelector + dashboardSelectors.goToAccountSummarySelector),
                page.waitForResponse(response => response.url().includes(dashboardSelectors.accountSummaryLoadedApiPath) && response.status() === 200),
            ]);
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | retryClickOnAccountSummaryAndGetBill done`);
            return await response___.json();
        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: Account ${accountNumber} | retryClickOnAccountSummaryAndGetBill error`, e);
            await page.reload({waitUntil: 'networkidle2'});
        }
    }
}

main()
