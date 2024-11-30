require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofRegina');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9,
}

let loginDetails = {
    loginUrl: 'https://myaccount.regina.ca/Account/Login',
    usernameSelector: '#logonIdentifier',
    passwordSelector: '#password',
    loginButtonSelector: 'button#next',
    loginSuccessSelector: '.application-button-container',
    badCredentialsSelector: '.error p[role="alert"]',
    removeCustomAttribute: {selector: "#logonIdentifier", attribute: "pattern"},
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    /*
    TODO
     */
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(426);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9,
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            process.exit(0)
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

main()
