require("dotenv").config()
const debug = require('debug')('ep-scraper:eversource');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    getCompanyNameFromFile,
    ensureFolderExists, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFileIfExists, randomSleepDuration,
    getAccounts,
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    args: [ '--start-maximized'],
    scraperId: 17 //TODO update this
}

let loginDetails = {
    loginUrl: 'https://www.eversource.com/security/account/login?ReturnUrl=/cg/customer/accountoverview',
    usernameSelector: 'input[aria-label*="Email or Username"]',
    passwordSelector: "#password",
    loginButtonSelector: 'button[name="Sign In"]',
    loginSuccessSelector: '#dt-mfa-askmeagainlater, [aria-label="sign out"]',
    badCredentialsSelector: ".c-form-error-message p",
    invalidFormDataEntered: ".bx--form-requirement",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPageUrl: 'https://www.eversource.com/content/residential/account-billing/past-bills-payments'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(155);
    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 45, // TODO update this ID
            online_access_username: account.online_access_username,
        }

        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            process.exit();
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
    }

    await browserHelper.closeCurrentContext();
    debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(account) {

}

async function scrapeAccount(page, accountNumber) {

}

main()
