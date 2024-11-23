require("dotenv").config()
const debug = require('debug')('ep-scraper:districtofcolumbiaaaterandsewerauthority');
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
    scraperId: 9,// TODO update this
}

let loginDetails = {
    loginUrl: 'http://www.mydcwater.com',
    usernameSelector: '[placeholder="User ID"]',
    passwordSelector: '[placeholder="Password"]',
    loginButtonSelector: '#body_content_btnLogin',
    loginSuccessSelector: '#dummy-selector-for-now', // TODO update this,
    badCredentialsSelector: ".LoginErrorsBlock",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(307);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9,  // TODO update this,
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            process.exit()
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

    /*
    TODO
     */
}

async function scrapeAccount(page, account) {

    /*
    TODO
     */
}

async function getAllAccounts(page) {

    /*
    TODO
     */
}

main()
