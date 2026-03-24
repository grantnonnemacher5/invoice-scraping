require("dotenv").config()
const debug = require('debug')('ep-scraper:conedison');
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
    getFileNameMatchingRegex
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __waitForSelectorVisible: undefined,
    __postSubmitWaitOptions: 30 * 1000,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 7,
    // headless: false,
    userDataDir: `${process.cwd()}\\chrome-data-dir`,
    args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
}

let loginDetails = {
    loginUrl: 'https://www.coned.com/en/login',
    usernameSelector: "input[name*='LoginEmail']",
    passwordSelector: "input[name*='LoginPassword']",
    loginButtonSelector: 'button.js-login-submit-button',
    securityQuestionSelector: "p.js-new-device-intro",
    securityQuestionAnswerSelector: "#form-login-mfa-code",
    securityQuestionSubmitSelector: "button.js-device-submit-button",
    badSecurityQuestionSelector: ".js-login-new-device-error-msg",
    loginSuccessSelector: '.primary-nav-item__icon-logged-in',
    badCredentialsSelector: ".js-login-error-msg",
    invalidFormDataEntered: "#form-login-email-error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    online_access_security_question_answer: "Olive",
};

const dashboardSelectors = {
    accountsPageSelector: 'https://www.coned.com/en/accounts-billing/third-party/third-party-dashboard',
    accountRowSelector: '.dashboard-third-party-accounts__table-row a',
    currentBillSelector: '[data-module="ViewCurrentBill"]',
    viewBillPdfLinkSelector: 'a.js-bill-link',
    viewBillApiPath: 'blob.core.windows.net/cecony-bill/',
    downloadedFileRegex: new RegExp(/^[0-9a-z]{8}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{12}\.pdf$/)
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(62, {dateThreshold: 33}); // Has a weird issue where new bills can link to the previous bill when first added to the web site - this should help.
    for (let account of uniqueAccounts.filter(acc => /coned.com/.test(acc.online_access_url))) {
        const baseError = {
            utility_company_scraper_id: 7, //TODO: Update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        //loginDetails.online_access_security_question_answer = '_____' // update this to the right sql field if there's one
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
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

    await page.goto(dashboardSelectors.accountsPageSelector, {waitUntil: 'networkidle0'});
    let accounts = await getAccountsFromPage(page);
    debug("Accounts found: (", accounts, ')', JSON.stringify(accounts), accounts.length);
    accounts = accounts.filter(a => acctNums.map(num => num.replace(/[^\d]/g, "")).includes(a.accountNumber) )
    debug("Accounts filtered: (", accounts, ")", JSON.stringify(accounts), accounts.length)
    for (let i = 0; i < accounts.length; i++) {
        const account = accounts[i];
        debug(`[${account.accountNumber}][${i + 1}/${accounts.length}] Scraping account...`);
        await page.goto(account.accountHref, {waitUntil: 'networkidle0'});
        await page.waitForSelector(dashboardSelectors.currentBillSelector);
        debug(`[${account.accountNumber}][${i + 1}/${accounts.length}] Found current bill`);
        try {

            await scrapeAccount(page, account.accountNumber);
        } catch(e) {
            debug("error scraping account", e)
        }
        debug(`[${account.accountNumber}][${i + 1}/${accounts.length}] Done scraping account.`);
    }
}

async function getAccountsFromPage(page) {
    return await page.evaluate((accountRowSelector) => {
        const accountRows = Array.from(document.querySelectorAll(accountRowSelector));
        return accountRows.map(row => {
            return {
                accountHref: row.href,
                accountNumber: row.innerText.replace('Account Number', '').trim()
            }
        });
    }, dashboardSelectors.accountRowSelector);
}

async function scrapeAccount(page, accountNumber) {
    debug(`[${accountNumber}] getting invoice date...`);
    const invoiceDate = await page.evaluate((currentBillSelector) => {
        return document.querySelector(currentBillSelector).getAttribute('data-bill-date').replace(/-/g, '');
    }, dashboardSelectors.currentBillSelector)
    await randomSleepDuration(debug,2,3)
    debug(`[${accountNumber}] Clicking view bill...`);
    const downloadBillAnchor = await page.$(dashboardSelectors.viewBillPdfLinkSelector);
    if (downloadBillAnchor) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        downloadBillAnchor.click();

        await randomSleepDuration(debug,120,180)
        
        debug(`[${accountNumber}] Clicked viewBillAnchor`);
        
        // wait for the file to be downloaded
        await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileRegex]);
        await randomSleepDuration(debug,10,15)
        
        debug(`[${accountNumber}] invoice Downloaded...`);
        
        const targetFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
        
        // get the file matching above regex
        const downloadedFileName = await getFileNameMatchingRegex(browserHelper.__downloadPath, dashboardSelectors.downloadedFileRegex);

        await randomSleepDuration(debug,10,15)
        if (downloadedFileName) {
            debug(`Renaming file: `, downloadedFileName, "to", targetFileName)
            await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, downloadedFileName);
        }
        await randomSleepDuration(debug,10,15)
        // rename the file
        debug(`[${accountNumber}] invoice Renamed...`);
        
    }
    await randomSleepDuration(debug,2,3)
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${accountNumber}] cleaning up...`);
}

main()
